import { useState, useEffect, useCallback, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useProjectStore } from '../../store/useProjectStore';
import { useAppStore } from '../../store/useAppStore';
import { useFileTree } from '../../hooks/useFileTree';
import { useFileSystemEvents } from '../../hooks/useFileSystemEvents';
import type { FileSystemEvent } from '../../services/eventService';
import { FileTreeItem } from './FileTreeItem';
import { WatchedFiles } from './WatchedFiles';
import { FavouriteFiles } from './FavouriteFiles';
import { FileTypeFilterPopup } from './FileTypeFilterPopup';
import { WatchConfigPopup } from './WatchConfigPopup';
import { useFileFilterStore } from '../../store/useFileFilterStore';

interface FileTreeProps {
  onFileSelect: (path: string, name: string) => void;
}

export function FileTree({ onFileSelect }: FileTreeProps) {
  const [filter, setFilter] = useState('');
  const [allExpanded, setAllExpanded] = useState(false);
  const [showTypeFilter, setShowTypeFilter] = useState(false);
  const typeFilterActive = useFileFilterStore((s) => s.isCustomised());
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const [showWatchConfig, setShowWatchConfig] = useState(false);
  const [watchesVersion, setWatchesVersion] = useState(0);
  const watchConfigButtonRef = useRef<HTMLButtonElement>(null);

  const currentProject = useProjectStore((state) => state.currentProject);
  const currentFile = useProjectStore((state) => state.currentFile);
  const leftPanelVisible = useAppStore((state) => state.leftPanelVisible);
  const setLeftPanelVisible = useAppStore((state) => state.setLeftPanelVisible);
  const leftPanelWidth = useAppStore((state) => state.leftPanelWidth);
  const setLeftPanelWidth = useAppStore((state) => state.setLeftPanelWidth);

  const resizeRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    resizeRef.current = { startX: e.clientX, startWidth: leftPanelWidth };

    const handleMouseMove = (e: MouseEvent) => {
      if (!resizeRef.current) return;
      const delta = e.clientX - resizeRef.current.startX;
      const newWidth = Math.max(180, Math.min(600, resizeRef.current.startWidth + delta));
      setLeftPanelWidth(newWidth);
    };

    const handleMouseUp = () => {
      resizeRef.current = null;
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [leftPanelWidth, setLeftPanelWidth]);

  const {
    isLoading,
    treeData,
    openFolders,
    loadFileTree,
    applyFsChanges,
    toggleFolder,
    setOpenFolders,
  } = useFileTree(currentProject?.id || null);

  // Load file tree when project changes
  useEffect(() => {
    if (currentProject) {
      loadFileTree();
    }
  }, [currentProject, loadFileTree]);

  // Listen for file system changes and update incrementally. The Rust watcher
  // already coalesces disk bursts into a debounced batch of paths; we add a
  // short trailing debounce that accumulates paths across any back-to-back
  // batches, then re-scan only the affected folders (not the whole tree).
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingPathsRef = useRef<Set<string>>(new Set());
  const onFileSystemEvent = useCallback((event: FileSystemEvent) => {
    for (const p of event.paths) pendingPathsRef.current.add(p);
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const paths = Array.from(pendingPathsRef.current);
      pendingPathsRef.current.clear();
      applyFsChanges(paths);
    }, 250);
  }, [applyFsChanges]);
  useFileSystemEvents(currentProject?.id || null, onFileSystemEvent);

  // Expand to show current file when it changes
  useEffect(() => {
    if (currentFile && currentProject && !filter) {
      expandToCurrentFile();
    }
  }, [currentFile, currentProject, filter]);

  const expandToCurrentFile = useCallback(() => {
    if (!currentProject || !currentFile) return;

    // Get all parent folders of the current file
    const pathParts = currentFile.split('/').filter(p => p);
    const foldersToOpen: string[] = [];
    let currentPath = '';

    // Build up the path to the current file
    for (let i = 0; i < pathParts.length - 1; i++) {
      currentPath += '/' + pathParts[i];
      foldersToOpen.push(currentPath);
    }

    // Merge with what's already open — switching files/projects should reveal
    // the current file's path WITHOUT collapsing folders the user opened.
    setOpenFolders(Array.from(new Set([...openFolders, ...foldersToOpen])));
  }, [currentProject, currentFile, openFolders, setOpenFolders]);

  const handleToggleExpand = () => {
    if (!currentProject || !treeData) return;

    if (allExpanded) {
      setOpenFolders([]);
      setAllExpanded(false);
    } else {
      // Expand all folders - get all folder paths from cache
      const allFolders = Array.from(treeData.cache.keys());
      setOpenFolders(allFolders);
      setAllExpanded(true);
    }
  };

  // The open-folder set from just before a search started, so clearing the
  // filter restores what the user had open rather than collapsing everything.
  const preSearchOpenFolders = useRef<string[] | null>(null);

  // Always collapses every folder — an unambiguous escape from a fully-open
  // (and slow) tree, regardless of the toggle's state.
  const handleCollapseAll = useCallback(() => {
    if (!currentProject) return;
    setOpenFolders([]);
    setAllExpanded(false);
    preSearchOpenFolders.current = null;
  }, [currentProject, setOpenFolders]);

  // Native menu: View -> Collapse All Folders emits this event.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen('collapse-all-folders', () => handleCollapseAll())
      .then((fn) => { unlisten = fn; })
      .catch(() => {});
    return () => unlisten?.();
  }, [handleCollapseAll]);

  const restorePreSearchFolders = useCallback(() => {
    setOpenFolders(preSearchOpenFolders.current ?? []);
    preSearchOpenFolders.current = null;
    // The expandToCurrentFile effect (runs when filter clears) then merges the
    // current file's path back in on top of the restored set.
  }, [setOpenFolders]);

  const handleFilterChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newFilter = e.target.value;

    // Snapshot the open folders the first time a search begins.
    if (newFilter && !filter) {
      preSearchOpenFolders.current = openFolders;
    }

    setFilter(newFilter);

    // Auto-expand folders containing matches when filtering
    if (newFilter && currentProject && treeData) {
      expandFoldersWithMatches(newFilter);
    } else if (!newFilter && currentProject) {
      // Filter cleared — restore the pre-search open state.
      restorePreSearchFolders();
    }
  };

  const clearFilter = () => {
    setFilter('');
    if (currentProject) {
      // Restore the pre-search open state (expandToCurrentFile then reveals the
      // current file's path on top of it).
      restorePreSearchFolders();
    }
  };

  const expandFoldersWithMatches = (filterText: string) => {
    if (!currentProject || !filterText || !treeData) return;

    const foldersToExpand: string[] = [];

    // Recursively search for matches and collect parent folders using cache
    const searchInFolder = (folderPath: string, ancestorPaths: string[] = []): boolean => {
      const folderItems = treeData.cache.get(folderPath) || [];
      let hasMatch = false;

      for (const item of folderItems) {
        if (item.type === 'file') {
          // Check if file name matches (not path, only filename)
          if (fuzzyMatch(item.name, filterText)) {
            hasMatch = true;
            // Add all ancestor folders to expansion list
            ancestorPaths.forEach(path => {
              if (!foldersToExpand.includes(path)) {
                foldersToExpand.push(path);
              }
            });
          }
        } else if (item.type === 'folder') {
          // Check folder name itself
          const folderMatches = fuzzyMatch(item.name, filterText);

          // Recursively check children
          const childHasMatch = searchInFolder(item.path, [...ancestorPaths, folderPath, item.path]);

          if (childHasMatch || folderMatches) {
            hasMatch = true;
            // Add this folder and all ancestors to expansion list
            if (!foldersToExpand.includes(item.path)) {
              foldersToExpand.push(item.path);
            }
            ancestorPaths.forEach(path => {
              if (!foldersToExpand.includes(path)) {
                foldersToExpand.push(path);
              }
            });
          }
        }
      }

      return hasMatch;
    };

    // Search starting from root
    for (const item of treeData.rootItems) {
      if (item.type === 'folder') {
        searchInFolder(item.path, [item.path]);
      }
      // Top-level files don't need folder expansion
    }

    // Update open folders to include all folders with matches
    setOpenFolders(foldersToExpand);
  };

  if (!leftPanelVisible) {
    return (
      <div
        className="flex items-start p-2"
        style={{
          backgroundColor: 'var(--surface-panel)',
          borderRight: '1px solid var(--border-primary)'
        }}
      >
        <button
          onClick={() => setLeftPanelVisible(true)}
          className="p-1"
          style={{ color: 'var(--text-secondary)' }}
          title="Show Files"
        >
          <i className="fas fa-chevron-right"></i>
        </button>
      </div>
    );
  }

  return (
    <div
      className="panel flex flex-col relative"
      style={{
        minWidth: '180px',
        width: `${leftPanelWidth}px`,
        backgroundColor: 'var(--surface-panel)',
        borderRight: '1px solid var(--border-primary)',
        flexShrink: 0,
      }}
    >
      <div
        className="flex items-center px-4 gap-2 flex-shrink-0 relative"
        style={{
          height: '60px',
          borderBottom: '1px solid var(--border-primary)',
          backgroundColor: 'var(--bg-tertiary)'
        }}
      >
        <input
          type="text"
          value={filter}
          onChange={handleFilterChange}
          placeholder="Filter files..."
          className="flex-1 px-2 py-1 text-xs rounded focus:outline-none focus:ring-1"
          style={{
            border: '1px solid var(--border-secondary)',
            backgroundColor: 'var(--bg-secondary)',
            color: 'var(--text-primary)'
          }}
        />
        {filter && (
          <button
            onClick={clearFilter}
            className="p-1"
            style={{ color: 'var(--text-tertiary)' }}
            title="Clear Filter"
          >
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
        <button
          ref={filterButtonRef}
          onClick={() => setShowTypeFilter((v) => !v)}
          className="p-1"
          style={{ color: typeFilterActive ? 'var(--accent-primary)' : 'var(--text-secondary)' }}
          title="Filter file types"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M3 4h18l-7 8v6l-4 2v-8z" />
          </svg>
        </button>
        {showTypeFilter && (
          <FileTypeFilterPopup
            anchorRef={filterButtonRef}
            onClose={() => setShowTypeFilter(false)}
          />
        )}
        <button
          onClick={handleCollapseAll}
          className="p-1"
          style={{ color: 'var(--text-secondary)' }}
          title="Collapse All Folders"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 15l7-7 7 7" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 20l7-7 7 7" opacity="0.5" />
          </svg>
        </button>
        <button
          onClick={handleToggleExpand}
          className="p-1"
          style={{ color: 'var(--text-secondary)' }}
          title={allExpanded ? "Collapse All" : "Expand All"}
        >
          {allExpanded ? (
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 16 16">
              <line x1="2" y1="3" x2="2" y2="5" strokeWidth="2" strokeLinecap="round" />
              <line x1="2" y1="3" x2="6" y2="3" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="7" x2="8" y2="7" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="11" x2="8" y2="11" strokeWidth="2" strokeLinecap="round" />
            </svg>
          ) : (
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 16 16">
              <line x1="2" y1="3" x2="2" y2="5" strokeWidth="2" strokeLinecap="round" />
              <line x1="2" y1="3" x2="6" y2="3" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="5" x2="5" y2="7" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="5" x2="8" y2="5" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="9" x2="8" y2="9" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="11" x2="5" y2="13" strokeWidth="2" strokeLinecap="round" />
              <line x1="5" y1="11" x2="8" y2="11" strokeWidth="2" strokeLinecap="round" />
            </svg>
          )}
        </button>
        <button
          onClick={() => setLeftPanelVisible(false)}
          className="p-1"
          style={{ color: 'var(--text-secondary)' }}
          title="Hide Panel"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7" />
          </svg>
        </button>
      </div>
      <div className="text-sm flex-1 overflow-y-auto">
        {/* Favourites section */}
        {currentProject && <FavouriteFiles onFileSelect={onFileSelect} />}

        {/* Watched files section */}
        {currentProject && <WatchedFiles onFileSelect={onFileSelect} refreshKey={watchesVersion} />}

        <div className="p-4">
        {!currentProject ? (
          <p className="italic text-sm" style={{ color: 'var(--text-tertiary)' }}>Select a project to browse</p>
        ) : isLoading ? (
          <p className="italic text-sm" style={{ color: 'var(--text-tertiary)' }}>Loading file tree...</p>
        ) : !treeData || treeData.rootItems.length === 0 ? (
          <p className="italic text-sm" style={{ color: 'var(--text-tertiary)' }}>No files found</p>
        ) : (
          treeData.rootItems.map((item) => (
            <FileTreeItem
              key={item.path}
              item={item}
              onFileSelect={onFileSelect}
              openFolders={openFolders}
              allItems={treeData.cache}
              onToggle={toggleFolder}
              filter={filter}
            />
          ))
        )}
        </div>
      </div>

      {/* Bottom bar: per-project watched-files configuration */}
      <div
        className="flex items-center px-4 gap-2 flex-shrink-0 relative"
        style={{
          height: '40px',
          borderTop: '1px solid var(--border-primary)',
          backgroundColor: 'var(--bg-tertiary)',
        }}
      >
        <button
          ref={watchConfigButtonRef}
          onClick={() => setShowWatchConfig((v) => !v)}
          disabled={!currentProject}
          className="p-1 flex items-center gap-1.5 text-xs"
          style={{ color: currentProject ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}
          title="Configure watched files for this project"
        >
          <i className="fas fa-binoculars" />
          Watched files
        </button>
        {showWatchConfig && currentProject && (
          <WatchConfigPopup
            projectId={currentProject.id}
            anchorRef={watchConfigButtonRef}
            onClose={() => setShowWatchConfig(false)}
            onChange={() => setWatchesVersion((v) => v + 1)}
          />
        )}
      </div>

      {/* Resize handle */}
      <div
        className="absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-blue-400 transition-colors"
        style={{ backgroundColor: 'transparent' }}
        onMouseDown={handleResizeStart}
        onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'var(--accent-primary)'}
        onMouseLeave={(e) => e.currentTarget.style.backgroundColor = 'transparent'}
      />
    </div>
  );
}

function fuzzyMatch(str: string, pattern: string): boolean {
  if (!pattern) return true;

  str = str.toLowerCase();
  pattern = pattern.toLowerCase();

  // Simple substring match - pattern must appear consecutively in the string
  return str.includes(pattern);
}
