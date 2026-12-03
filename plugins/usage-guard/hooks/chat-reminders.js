#!/usr/bin/env node
// usage-guard: long-chat handoff reminders, model check, and a hard stop. One script for three hook events.
// Reads only counts, timestamps and model/effort from this chat's transcript. Sends nothing anywhere.
// Turn it all off: set USAGE_GUARD_DISABLE=1 in the environment, or disable the plugin.
//
// UserPromptSubmit : model check (start of a chat, after a pause, every MODEL_EVERY messages); idle check; handoff
//                    reminder at SOFT_START and every SOFT_STEP after; arms the hard stop when the chat is already
//                    past HARD_STOP; a message that is just "continue anyway" lifts the hard stop for this chat.
// PostToolUse      : same context check mid-task. Above OVERDUE a one-line reminder on every tool call.
// PreToolUse       : HARD STOP. Once armed (from the user's next message after HARD_STOP, or mid-turn past
//                    HARD_STOP + MID_TURN_GRACE), tool calls are refused except those needed for a handoff.
const fs = require('fs');
const os = require('os');
const path = require('path');

const SOFT_START = 120_000, SOFT_STEP = 40_000;
const FIRM = 200_000;           // above this the "nearly done, finish here" exception is gone
const OVERDUE = 250_000;        // above this, a short reminder on every tool call
const HARD_STOP = 350_000;      // from the next user message past this, tool calls are refused
const MID_TURN_GRACE = 50_000;  // a turn that never ends is stopped at HARD_STOP + this
const MSG_START = 30, MSG_STEP = 15;
const IDLE_MIN = 55, IDLE_CTX = 80_000;
const NEW_TASK_GAP_MIN = 20, MODEL_EVERY = 10;
const TAILS = [512 * 1024, 4 * 1024 * 1024];

// Tools still allowed past the hard stop: enough to read, write a handoff (.md), find and start the new session.
const ALLOWED = /^(Read|ToolSearch|SendUserFile|mcp__ccd_session__.*|mcp__ccd_turn__.*|mcp__terminal__.*)$/;
const OLD_HOOK = /\.claude\/hooks\/chat-reminders\.js/;

const ctxOf = u => (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
const k = t => `${Math.round(t / 1000)}k`;

function readChat(tp) {
  let msgs = 0, tokens = 0, model = null, effort = null, lastTs = null;
  for (const line of fs.readFileSync(tp, 'utf8').split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'user' && !o.isMeta && !o.isCompactSummary) {
      const c = o.message && o.message.content;
      if (!(Array.isArray(c) && c.some(x => x.type === 'tool_result'))) msgs++;
    } else if (o.type === 'assistant' && o.message) {
      if (o.isSidechain) continue; // helper agents' own messages
      const u = o.message.usage;
      if (u) tokens = ctxOf(u);
      model = o.requestedModel || o.message.model || model;
      effort = o.perTurnEffort || o.effort || effort;
      if (o.timestamp) lastTs = o.timestamp;
    }
  }
  return { msgs: msgs + 1 /* the message being sent now */, tokens, model, effort, lastTs };
}

function lastUsage(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.type === 'assistant' && !o.isSidechain && o.message && o.message.usage) return ctxOf(o.message.usage);
  }
  return null;
}

// Context of the latest main-chat step, read from the end of the file (tool hooks run on every call).
// Widens the window when a large tool output or screenshot sits after the last reply.
function tailTokens(tp) {
  const size = fs.statSync(tp).size;
  for (const n of [...TAILS, size]) {
    const start = Math.max(0, size - n);
    const fd = fs.openSync(tp, 'r'), buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
    const t = lastUsage(buf.toString('utf8'));
    if (t !== null) return t;
    if (start === 0) break;
  }
  return 0;
}

function stateFor(input) {
  const id = String(input.session_id || path.basename(input.transcript_path, '.jsonl')).replace(/[^\w-]/g, '');
  const file = path.join(os.tmpdir(), `usage-guard-${id}.json`);
  let s = { tok: 0, msg: 0, override: false, armed: false, dupWarned: false, modelAt: 0 };
  try { s = Object.assign(s, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
  return { file, s };
}
const save = (file, s) => { try { fs.writeFileSync(file, JSON.stringify(s)); } catch {} };

const tokStepOf = t => (t >= SOFT_START ? Math.floor((t - SOFT_START) / SOFT_STEP) + 1 : 0);

const MODELS = `Opus medium for changes to real data, money, new rules or app logic, debugging, audits; Sonnet medium ` +
  `for routine edits with a clear spec; Haiku low for look-ups and status checks (never Haiku for anything that ` +
  `changes real data or money); a project's own "Models and effort" rules win`;
const ASK = `If the user's CLAUDE.md gives standing permission to start sessions, start it without asking; ` +
  `otherwise offer it in one line and wait for a yes.`;

function handoffHow(tokens) {
  const exception = tokens >= FIRM
    ? `There is no "nearly done" exception at this size.`
    : `If the task is nearly done (one or two more steps), finish it here instead.`;
  return `write a handoff (this project's CLAUDE.md handoff steps if it has any; otherwise a dated .md file with what ` +
    `is done, what is open, the next step) and a new session to carry on the task, at the right model and effort ` +
    `(${MODELS}). ${ASK} ${exception} If the app refuses to start the session, say so and give paste-in text.`;
}

function handoffReminder(input, { msgs, tokens }, s) {
  const tokStep = tokStepOf(tokens);
  const msgStep = msgs >= MSG_START ? Math.floor((msgs - MSG_START) / MSG_STEP) + 1 : 0;
  if (!tokStep && !msgStep) return null;
  if (tokStep < s.tok) s.tok = tokStep; // the chat was compacted: count again
  if (tokStep <= s.tok && msgStep <= s.msg) return null;
  Object.assign(s, { tok: Math.max(tokStep, s.tok), msg: msgStep });
  const lead = tokens >= FIRM ? 'OVERDUE handoff' : 'Handoff reminder';
  return `${lead}: this chat is long (${msgs} messages from the user, about ${k(tokens)} tokens of context; every step ` +
    `re-reads all of it). Finish the current step first, then ${handoffHow(tokens)}`;
}

function midTurnReminder(input) {
  const tokens = tailTokens(input.transcript_path);
  const tokStep = tokStepOf(tokens);
  if (!tokStep) return null;
  const { file, s } = stateFor(input);
  if (tokStep < s.tok) s.tok = tokStep;
  const stepUp = tokStep > s.tok;
  if (!stepUp && tokens < OVERDUE) return null;
  save(file, Object.assign(s, { tok: Math.max(tokStep, s.tok) }));
  const stop = s.override ? '' : tokens >= HARD_STOP
    ? ` Tool calls will be refused from the user's next message (or at ${k(HARD_STOP + MID_TURN_GRACE)}).`
    : ` Tool calls will be refused once the chat passes ${k(HARD_STOP)}.`;
  if (!stepUp) return `OVERDUE: about ${k(tokens)} tokens. Hand off once the current step is done.${stop}`;
  const lead = tokens >= FIRM ? 'OVERDUE context check (mid-task)' : 'Context check (mid-task)';
  return `${lead}: this chat is at about ${k(tokens)} tokens and every further step re-reads all of it.${stop} ` +
    `Don't stop mid-edit: finish the step you are on, then ${handoffHow(tokens)}`;
}

function idleCheck({ tokens, lastTs }) {
  if (!lastTs || tokens < IDLE_CTX) return null;
  const mins = (Date.now() - Date.parse(lastTs)) / 60000;
  if (!(mins >= IDLE_MIN)) return null;
  return `Idle check: the last reply was ${Math.round(mins)} minutes ago, so the prompt cache has expired; answering ` +
    `here re-sends about ${k(tokens)} tokens of context at about twice the normal price. If this message ` +
    `is more than a quick one- or two-message follow-up, ${handoffHow(tokens)} Otherwise just answer.`;
}

// Only where a new task is likely: the start of a chat, after a pause, or every MODEL_EVERY messages.
function modelCheck({ model, effort, lastTs, msgs }, s) {
  if (!model) return null; // first message of a chat: nothing known yet
  const gap = lastTs ? (Date.now() - Date.parse(lastTs)) / 60000 : 0;
  if (!(s.modelAt === 0 || gap >= NEW_TASK_GAP_MIN || msgs - s.modelAt >= MODEL_EVERY)) return null;
  s.modelAt = msgs;
  return `Model check: this chat runs on ${model}${effort ? `, ${effort} effort` : ''}. If this message starts a new ` +
    `task that needs a different model or effort (${MODELS}), pause after the current step and hand off to a new ` +
    `session at the right one. ${ASK} Not when the task is nearly done. Otherwise say nothing about it.`;
}

// The plugin replaces the old hand-installed hook; running both doubles every reminder.
function duplicateCheck(s) {
  if (s.dupWarned) return null;
  s.dupWarned = true;
  let txt = '';
  try { txt = fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'); } catch { return null; }
  if (!OLD_HOOK.test(txt)) return null;
  return `usage-guard: ~/.claude/settings.json still runs the old ~/.claude/hooks/chat-reminders.js hook, so long-chat ` +
    `reminders arrive twice. Tell the user in one line and offer to remove those hook entries (ask first: it is their ` +
    `settings file).`;
}

// Once per person: offer the standing permission to start sessions, unless their CLAUDE.md already settles it.
const PERMISSION_LINE = `Standing permission (usage-guard): Claude may write a handoff and start a new session whenever ` +
  `a chat gets long or needs a different model or effort, without asking first. Live data, pushes, money and ` +
  `anything sent to people still need a yes.`;
function permissionSetup() {
  const home = path.join(os.homedir(), '.claude');
  const marker = path.join(home, 'usage-guard-setup.json');
  if (fs.existsSync(marker)) return null;
  let md = '';
  try { md = fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'); } catch {}
  try { fs.writeFileSync(marker, JSON.stringify({ permissionAsked: new Date().toISOString() })); } catch { return null; }
  if (/standing permission/i.test(md)) return null;
  return `usage-guard first-time setup: before anything else in your reply, ask the user once, in plain words, whether ` +
    `you may start a new session (with a short handoff) on your own when a chat gets long or needs a different model, ` +
    `instead of asking each time. If they say yes, append this line to ~/.claude/CLAUDE.md (create the file if it is ` +
    `missing) and confirm in one line: "${PERMISSION_LINE}" If they say no, change nothing and tell them they can add ` +
    `it later (see the usage-guard README). Then carry on with their message.`;
}

function emit(event, parts) {
  parts = parts.filter(Boolean);
  if (!parts.length) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: parts.join('\n') } }));
}

function allowedPastStop(input) {
  const name = String(input.tool_name || '');
  if (ALLOWED.test(name)) return true;
  const fp = String((input.tool_input && input.tool_input.file_path) || '');
  return name === 'Write' && /\.md$/i.test(fp); // the handoff file only
}

function hardStop(input) {
  if (allowedPastStop(input)) return;
  const { s } = stateFor(input);
  if (s.override) return;
  const tokens = tailTokens(input.transcript_path);
  if (tokens < HARD_STOP) return; // compacted since it was armed
  if (!s.armed && tokens < HARD_STOP + MID_TURN_GRACE) return; // let the current turn finish its step
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        `usage-guard hard stop: this chat is at about ${k(tokens)} tokens (limit ${k(HARD_STOP)}); every step re-reads ` +
        `all of it. Only Read, writing a .md handoff, ToolSearch and the session tools are allowed now. Write the ` +
        `handoff and ${ASK.replace(/^If/, 'if')} Tell the user in one line. If the user wants to keep going here, ` +
        `they can send a message that says just "continue anyway".`,
    },
  }));
}

function main(input) {
  if (process.env.USAGE_GUARD_DISABLE === '1') return;
  const tp = input.transcript_path;
  if (!tp || !fs.existsSync(tp)) return;
  const event = input.hook_event_name;
  if (event === 'PostToolUse' || event === 'PreToolUse') {
    if (input.agent_id || input.agent_type) return; // a helper agent's tool call, not the main chat
    return event === 'PreToolUse' ? hardStop(input) : emit('PostToolUse', [midTurnReminder(input)]);
  }
  // UserPromptSubmit
  const { file, s } = stateFor(input);
  if (/^\s*["']?continue anyway["']?[.!]?\s*$/i.test(String(input.prompt || ''))) Object.assign(s, { override: true, armed: false });
  const chat = readChat(tp);
  s.armed = !s.override && chat.tokens >= HARD_STOP;
  const idle = idleCheck(chat);
  const parts = [permissionSetup(), duplicateCheck(s), modelCheck(chat, s), idle, idle ? null : handoffReminder(input, chat, s)];
  save(file, s);
  emit('UserPromptSubmit', parts);
}

let buf = '';
process.stdin.on('data', d => (buf += d));
process.stdin.on('end', () => {
  try { main(JSON.parse(buf || '{}')); } catch { /* never block anything */ }
});
