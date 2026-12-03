#!/usr/bin/env python3
"""Read-only token usage report from ~/.claude/projects transcripts. Prints only."""
import argparse, collections, datetime as dt, glob, json, os, statistics as st

ROOT = os.path.expanduser('~/.claude/projects')
IMG_DOC_TOKENS = 1600  # images/documents counted flat, never by base64 length


def ts(o):
    try:
        return dt.datetime.fromisoformat(o['timestamp'].replace('Z', '+00:00'))
    except Exception:
        return None


def is_tool_result(c):
    return isinstance(c, list) and any(isinstance(x, dict) and x.get('type') == 'tool_result' for x in c)


def est_tokens(x):
    """Rough token size of a content block; images/documents flat 1,600."""
    if isinstance(x, dict) and x.get('type') in ('image', 'document'):
        return IMG_DOC_TOKENS
    if isinstance(x, list):
        return sum(est_tokens(i) for i in x)
    if isinstance(x, dict):
        return sum(est_tokens(v) for v in x.values()) if x.get('type') != 'text' else len(x.get('text', '')) // 4
    return len(x) // 4 if isinstance(x, str) else 0


def load(files, start, end):
    """Return dict sid -> session stats for main-thread steps in [start,end)."""
    S = {}
    for f in files:
        sub = '/subagents/' in f
        parts = f.split('/')
        sid = parts[-3] if sub else os.path.basename(f)[:-6]
        s = S.setdefault(sid, dict(proj=f[len(ROOT) + 1:].split('/')[0], steps=[], umsgs=0, side=0, sidetok=0,
                                   toolres=0, models=collections.Counter()))
        seen = {}
        order = []
        prevtype = None
        stepcount = None
        for line in open(f, errors='ignore'):
            try:
                o = json.loads(line)
            except Exception:
                continue
            t = ts(o)
            if o.get('type') == 'user':
                if t and not (start <= t < end):
                    continue
                c = (o.get('message') or {}).get('content')
                if o.get('isCompactSummary'):
                    prevtype = 'compact'
                elif is_tool_result(c):
                    s['toolres'] += est_tokens(c)
                elif not sub and not o.get('isSidechain') and not o.get('isMeta'):
                    s['umsgs'] += 1
                    prevtype = 'user'
                    order.append(('U', None))
                continue
            if o.get('type') != 'assistant':
                continue
            u = (o.get('message') or {}).get('usage')
            if not u or not t or not (start <= t < end):
                continue
            mid = (o['message'].get('id'), o.get('requestId'))
            rec = dict(t=t, m=o['message'].get('model', '?'), i=u.get('input_tokens', 0) or 0,
                       cr=u.get('cache_read_input_tokens', 0) or 0, cw=u.get('cache_creation_input_tokens', 0) or 0,
                       out=u.get('output_tokens', 0) or 0, after=prevtype)
            cc = u.get('cache_creation') or {}
            rec['cw5'] = cc.get('ephemeral_5m_input_tokens', 0) or 0
            rec['cw1'] = rec['cw'] - rec['cw5']
            prevtype = None
            side = sub or o.get('isSidechain')
            if mid[0] and mid in seen:  # streaming duplicate: keep latest usage
                seen[mid].update(rec)
                continue
            rec['side'] = bool(side)
            seen[mid] = rec
            order.append(('A', rec))
        for k, r in order:
            if k != 'A':
                continue
            if r['side']:
                s['side'] += 1
                s['sidetok'] += r['i'] + r['cr'] + r['cw'] + r['out']
            else:
                s['steps'].append(r)
        # steps per user message (main thread)
        n = 0
        counts = []
        for k, r in order:
            if k == 'U':
                if n:
                    counts.append(n)
                n = 0
            elif not r['side']:
                n += 1
        if n:
            counts.append(n)
        s['perumsg'] = counts
        for r in s['steps']:
            s['models'][r['m']] += 1
    return {k: v for k, v in S.items() if v['steps'] or v['side']}


def cost(r):
    return r['i'] + 0.1 * r['cr'] + 2 * r['cw1'] + 1.25 * r['cw5'] + 5 * r['out']


def analyse(S):
    R = dict(sessions=0, steps=0)
    parts = collections.Counter()
    first_ctx, per_msg = [], []
    over150 = idle = miss = 0
    models = collections.Counter()
    side = 0
    top = []
    nmain = 0
    for sid, s in S.items():
        st_ = s['steps']
        sc = sum(cost(r) for r in st_)
        for r in st_:
            parts['Cache reads (x0.1)'] += 0.1 * r['cr']
            parts['Cache writes (x2, 5m x1.25)'] += 2 * r['cw1'] + 1.25 * r['cw5']
            parts['Output (x5)'] += 5 * r['out']
            parts['Fresh input (x1)'] += r['i']
        side += s['sidetok']
        per_msg += s['perumsg']
        models += s['models']
        prev = None
        for n, r in enumerate(st_):
            nmain += 1
            ctx = r['i'] + r['cr'] + r['cw']
            if n == 0:
                first_ctx.append(ctx)
            if ctx > 150000:
                over150 += 1
            if r['cw'] > 20000 and prev:
                gap = (r['t'] - prev['t']).total_seconds()
                if gap > 3600:
                    idle += 1
                elif r['after'] != 'compact' and r['m'] == prev['m'] and r['cr'] < (prev['i'] + prev['cr'] + prev['cw']) * 0.5:
                    miss += 1
            prev = r
        if st_:
            top.append((sc, sid, s))
    tot = sum(parts.values()) or 1
    top.sort(key=lambda x: -x[0])
    return dict(parts=parts, tot=tot, first_ctx=first_ctx, per_msg=per_msg, over150=over150, idle=idle, miss=miss,
                models=models, side=side, top=top[:5], nmain=nmain, sessions=len(S))


def med(x):
    return int(st.median(x)) if x else 0


def report(A, label, days=7):
    L = [f'## {label}', f"{A['sessions']} sessions, {A['nmain']:,} main-chat steps. "
         f"Total cost: {A['tot']/1e6:,.1f}M input-token equivalents."]
    L.append('\n**Where the cost goes**')
    for k, v in sorted(A['parts'].items(), key=lambda x: -x[1]):
        L.append(f'- {k}: {100*v/A["tot"]:.0f}%')
    fc = med(A['first_ctx'])
    share = 100 * A['over150'] / A['nmain'] if A['nmain'] else 0
    tm = sum(A['models'].values()) or 1
    opus = 100 * sum(v for k, v in A['models'].items() if 'opus' in k) / tm
    L.append('\n**Habits vs targets**')
    L.append(f'- Median starting context: {fc/1000:.0f}k (target under 60k; the desktop app floor is about 88k) '
             f'{"OK" if fc < 60000 else "MISS"}')
    L.append(f'- Median steps per user message: {med(A["per_msg"])}')
    L.append(f'- Steps above 150k context: {share:.0f}% (target under 30%) {"OK" if share < 30 else "MISS"}')
    L.append(f'- Idle re-sends (gap over 1h, big cache rewrite): {A["idle"]} = {A["idle"]*7/days:.0f} a week (target under 50 a week) '
             f'{"OK" if A["idle"]*7/days < 50 else "MISS"}')
    L.append(f'- Mid-session cache misses: {A["miss"]} (edits to CLAUDE.md, memory, connectors or model switches)')
    L.append(f'- Opus share of steps: {opus:.0f}% (target under 65%) {"OK" if opus < 65 else "MISS"}')
    L.append('\n**Model mix (steps)**')
    for k, v in A['models'].most_common(5):
        L.append(f'- {k}: {100*v/tm:.0f}%')
    L.append(f'\nHelper-agent tokens: {A["side"]/1e6:,.1f}M')
    L.append('\n**Top 5 sessions by cost**')
    for c, sid, s in A['top']:
        mx = max((r['i'] + r['cr'] + r['cw'] for r in s['steps']), default=0)
        L.append(f'- {c/1e6:.1f}M, {len(s["steps"])} steps, {s["umsgs"]} messages, peak {mx/1000:.0f}k, '
                 f'project {s["proj"][-35:]}, id {sid[:8]}')
    return '\n'.join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--days', type=int, default=7)
    ap.add_argument('--compare-days', type=int, default=0)
    a = ap.parse_args()
    now = dt.datetime.now(dt.timezone.utc)
    start = now - dt.timedelta(days=a.days)
    files = glob.glob(ROOT + '/**/*.jsonl', recursive=True)
    cur = analyse(load(files, start, now))
    print(f'# Usage check ({now.date()})\n')
    print(report(cur, f'Last {a.days} days', a.days))
    if a.compare_days:
        prev_start = start - dt.timedelta(days=a.compare_days)
        prev = analyse(load(files, prev_start, start))
        print('\n' + report(prev, f'Previous {a.compare_days} days (comparison)', a.compare_days))
    print('\n_Read-only: nothing was changed or sent._')


if __name__ == '__main__':
    main()
