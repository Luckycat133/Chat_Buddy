#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read-only SessionStart context; malformed or out-of-scope input fails open."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

def in_project(raw):
    if not isinstance(raw, str) or not raw or not Path(raw).is_absolute():
        return False
    current = Path(raw).resolve(strict=True)
    if not current.is_dir() or (current != ROOT and ROOT not in current.parents):
        return False
    # A nested repository or separately instructed project owns its context.
    while current != ROOT:
        if any((current / marker).exists() for marker in
               ('.git', 'AGENTS.md', 'AGENTS.override.md', '.codex/config.toml', '.codex/hooks.json')):
            return False
        current = current.parent
    return True

def main():
    result = {}
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) <= 65536:
            data = json.loads(raw)
            if (isinstance(data, dict) and data.get('hook_event_name') == 'SessionStart'
                    and data.get('source') in ('startup', 'resume', 'compact', 'clear')
                    and in_project(data.get('cwd')) and in_project(str(Path.cwd()))):
                # Both clients use the same bounded, project-owned reminder.
                rule = ROOT / '.agents/rules/project-context.md'
                if rule.resolve(strict=True) == rule:
                    with rule.open(encoding='utf-8') as stream:
                        source = stream.read(1025)
                    _, separator, context = source.partition('\n---\n')
                    context = context.strip()
                    if len(source) <= 1024 and separator and 0 < len(context) <= 500:
                        result = {'hookSpecificOutput': {'hookEventName': 'SessionStart',
                                                        'additionalContext': context}}
    except (ValueError, TypeError, OSError, RuntimeError):
        pass
    print(json.dumps(result, ensure_ascii=False))

if __name__ == '__main__':
    main()
