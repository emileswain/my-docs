import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { invoke } from '@tauri-apps/api/core';

/**
 * Top-bar button that resolves a project-relative path sitting on the
 * clipboard. Copy something like `docs/reference/file.md` anywhere, click the
 * button, and it searches every project for that path and shows a popup of
 * clickable matches — click one to switch to that project and open the file.
 * Useful when a tool (e.g. Claude Code) prints a relative path and you want to
 * jump to whichever project actually has it.
 */
interface Match {
  groupSlug: string;
  groupTitle: string;
  subSlug: string;
  subTitle: string;
  projectPath: string;
  fullPath: string;
  name: string;
  relPath: string;
}

/** Pull a usable relative path out of arbitrary clipboard text. */
function extractPath(text: string): string {
  const firstLine = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  return firstLine
    .replace(/^['"`]+|['"`]+$/g, '') // surrounding quotes/backticks
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .trim();
}

export function PathFinder() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close the popup on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    setMatches(null);

    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setError('Could not read the clipboard.');
      setLoading(false);
      return;
    }

    const rel = extractPath(text);
    setQuery(rel);
    if (!rel) {
      setError('Clipboard is empty — copy a path like docs/reference/file.md first.');
      setLoading(false);
      return;
    }

    try {
      const found = await invoke<Match[]>('find_relative_path', { rel });
      setMatches(found);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const openMatch = (m: Match) => {
    setOpen(false);
    navigate(`/${m.groupSlug}/${m.subSlug}${m.relPath ? `/${m.relPath}` : ''}`);
  };

  return (
    <div ref={containerRef} className="relative flex-shrink-0">
      <button
        onClick={run}
        className="p-2 rounded focus:outline-none focus:ring-2"
        style={{ transition: 'background-color 0.15s' }}
        onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--surface-nav-hover)')}
        onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
        title="Find clipboard path across projects"
      >
        <i className="fas fa-link text-xl" style={{ color: 'var(--icon-primary)' }}></i>
      </button>

      {open && (
        <div
          className="absolute right-0 mt-2 rounded shadow-lg z-50 text-sm"
          style={{
            width: '360px',
            maxHeight: '420px',
            overflowY: 'auto',
            backgroundColor: 'var(--surface-panel)',
            border: '1px solid var(--border-primary)',
          }}
        >
          <div
            className="px-3 py-2 text-xs"
            style={{ borderBottom: '1px solid var(--border-primary)', color: 'var(--text-tertiary)' }}
          >
            {query ? (
              <>Clipboard path: <span style={{ color: 'var(--text-secondary)' }}>{query}</span></>
            ) : (
              'Clipboard path finder'
            )}
          </div>

          <div className="py-1">
            {loading ? (
              <div className="px-3 py-3" style={{ color: 'var(--text-tertiary)' }}>
                <i className="fas fa-spinner fa-spin mr-2" />Searching projects…
              </div>
            ) : error ? (
              <div className="px-3 py-3" style={{ color: 'var(--text-tertiary)' }}>{error}</div>
            ) : matches && matches.length > 0 ? (
              matches.map((m) => (
                <button
                  key={m.fullPath}
                  onClick={() => openMatch(m)}
                  className="w-full text-left px-3 py-2 flex flex-col"
                  style={{ transition: 'background-color 0.15s' }}
                  onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--surface-panel-hover)')}
                  onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
                >
                  <span style={{ color: 'var(--text-primary)' }}>
                    <i className="fas fa-folder-open mr-2" style={{ color: 'var(--accent-primary)' }} />
                    {m.groupTitle} / {m.subTitle}
                  </span>
                  <span className="truncate text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    {m.relPath}
                  </span>
                </button>
              ))
            ) : (
              <div className="px-3 py-3" style={{ color: 'var(--text-tertiary)' }}>
                No project contains <span style={{ color: 'var(--text-secondary)' }}>{query}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
