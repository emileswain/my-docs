import { useState, useCallback } from 'react';
import { useProjectStore } from '../store/useProjectStore';
import { useFileTreeStore } from '../store/useFileTreeStore';
import { useFileFilterStore } from '../store/useFileFilterStore';
import { fileService } from '../services/fileService';
import type { FileItem } from '../types';

/**
 * Upper bound on how many distinct folders one filesystem-change batch may
 * touch before we stop doing per-folder re-scans and fall back to a single full
 * re-hydration. This is the "refresh limit" that keeps a huge burst (e.g.
 * touching hundreds of files across many folders at once) from firing hundreds
 * of folder scans — above the cap, one coalesced rebuild is cheaper.
 */
const MAX_INCREMENTAL_DIRS = 40;

/**
 * useFileTree - Custom hook for managing file tree state and operations
 *
 * Purpose:
 * - Loads and caches entire file tree for a project
 * - Manages folder expand/collapse state
 * - Provides file tree data and operations to components
 *
 * Used by:
 * - FileTree component (primary consumer)
 *
 * Parameters:
 * - projectId: ID of the current project (null if no project selected)
 *
 * Returns:
 * - isLoading: Boolean indicating if file tree is being loaded
 * - treeData: Cached file tree data (includes cache Map and rootItems array)
 * - openFolders: Array of currently expanded folder paths
 * - loadFileTree: Function to load/reload the entire file tree
 * - toggleFolder: Function to expand/collapse a single folder
 * - setOpenFolders: Function to set multiple folders as open/closed
 *
 * Special considerations:
 * - Recursively loads ALL folders on initial load - may take time for large projects
 * - Cache is stored per-project in FileTreeStore
 * - Open folder state is persisted to localStorage
 * - All operations are no-ops if projectId is null
 */
export function useFileTree(projectId: string | null) {
  const [isLoading, setIsLoading] = useState(false);

  const currentSubProject = useProjectStore((state) => state.currentSubProject);
  const openFolders = useProjectStore((state) => state.openFolders);
  const setOpenFolders = useProjectStore((state) => state.setOpenFolders);
  const toggleFolder = useProjectStore((state) => state.toggleFolder);

  const fileTreeCache = useFileTreeStore((state) => state.fileTreeCache);
  const setFileTreeCache = useFileTreeStore((state) => state.setFileTreeCache);
  const mergeFolderItems = useFileTreeStore((state) => state.mergeFolderItems);
  const applyFolderUpdates = useFileTreeStore((state) => state.applyFolderUpdates);
  const getCache = useFileTreeStore((state) => state.getCache);

  // Enabled file types drive what the tree surfaces; changing them rebuilds it.
  const enabled = useFileFilterStore((state) => state.enabled);
  const extKey = enabled.join(',');

  // Full path -> subpath relative to the project root (for browse_project).
  const toSubpath = useCallback((root: string, path: string) => {
    return path === root ? '' : path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
  }, []);

  // Hydrate the entire tree in the background and mark it search-ready.
  const hydrateFull = useCallback(async (id: string) => {
    try {
      const { cache, rootItems } = await fileService.browseAllFolders(id, enabled);
      setFileTreeCache(id, { cache, rootItems, lastUpdated: Date.now(), hydrated: true, extKey });
    } catch (error) {
      console.error('Background tree hydration failed:', error);
    }
  }, [setFileTreeCache, enabled, extKey]);

  /**
   * Progressive load: paint just the root immediately (one call), then hydrate
   * the full tree in the background in a single browse_all — so open folders
   * fill in without firing a browse_project per open folder (which floods IPC
   * when many folders are open). If a cache already exists (project revisit or
   * fs-change), just re-hydrate silently without collapsing what's shown.
   */
  const loadFileTree = useCallback(async () => {
    if (!projectId) return;
    if (!currentSubProject || currentSubProject.id !== projectId) return;

    const root = currentSubProject.path;

    // Existing cache built with the SAME enabled types (revisit / fs-change):
    // re-hydrate silently. If the type filter changed, fall through to rebuild.
    const existing = getCache(projectId);
    if (existing && existing.extKey === extKey) {
      hydrateFull(projectId);
      return;
    }

    setIsLoading(true);
    try {
      // Initial paint: root only (one call). Background hydration fills the rest.
      const { items } = await fileService.browseProject(projectId, '', enabled);
      const cache = new Map<string, FileItem[]>([[root, items]]);
      setFileTreeCache(projectId, {
        cache,
        rootItems: items,
        lastUpdated: Date.now(),
        hydrated: false,
        extKey,
      });
    } catch (error) {
      console.error('Error loading file tree:', error);
    } finally {
      setIsLoading(false);
    }

    // Background: full hydration for search + open-folder contents.
    hydrateFull(projectId);
  }, [projectId, currentSubProject, getCache, hydrateFull, setFileTreeCache, enabled, extKey]);

  // Lazy-load a single folder on expand (no-op if already cached).
  const loadFolder = useCallback(async (folderPath: string) => {
    if (!projectId || !currentSubProject) return;
    const existing = getCache(projectId);
    if (existing?.cache.has(folderPath)) return;
    try {
      const { items } = await fileService.browseProject(
        projectId,
        toSubpath(currentSubProject.path, folderPath),
        enabled
      );
      mergeFolderItems(projectId, folderPath, items);
    } catch (error) {
      console.error('Error loading folder:', error);
    }
  }, [projectId, currentSubProject, getCache, mergeFolderItems, toSubpath, enabled]);

  /**
   * Apply a debounced batch of filesystem changes incrementally: re-scan only
   * the folders that actually changed and splice them into the cache, instead
   * of rebuilding the whole tree. A changed path affects its parent folder's
   * listing (and, if the path is itself a cached folder, its own listing).
   *
   * Only folders already present in the cache are touched — a change deep
   * inside a collapsed, never-loaded folder needs no work; it will be read
   * fresh when the user expands it. If a batch touches more folders than
   * MAX_INCREMENTAL_DIRS, we fall back to one coalesced full re-hydration.
   */
  const applyFsChanges = useCallback(async (paths: string[]) => {
    if (!projectId || !currentSubProject || currentSubProject.id !== projectId) return;
    const existing = getCache(projectId);
    if (!existing) return;

    const root = currentSubProject.path;
    const inProject = paths.filter((p) => p === root || p.startsWith(root + '/'));
    if (inProject.length === 0) return;

    // Distinct cached folders whose listing a changed path could alter.
    const dirs = new Set<string>();
    for (const p of inProject) {
      const parent = p.slice(0, p.lastIndexOf('/')) || root;
      if (existing.cache.has(parent)) dirs.add(parent);
      // The path may itself be a folder we track (created/removed/renamed).
      if (existing.cache.has(p)) dirs.add(p);
    }
    if (dirs.size === 0) return; // change was under an unloaded folder

    if (dirs.size > MAX_INCREMENTAL_DIRS) {
      hydrateFull(projectId);
      return;
    }

    // Re-scan each affected folder once. A folder that no longer exists reports
    // an error -> mark it gone so it (and its descendants) drop from the cache;
    // its parent's re-scan removes it from the visible listing.
    const updates = await Promise.all(
      Array.from(dirs).map(async (dir) => {
        try {
          const { items } = await fileService.browseProject(projectId, toSubpath(root, dir), enabled);
          return { dir, items };
        } catch {
          return { dir, gone: true };
        }
      })
    );
    applyFolderUpdates(projectId, root, updates);
  }, [projectId, currentSubProject, getCache, hydrateFull, applyFolderUpdates, toSubpath, enabled]);

  const getTreeData = useCallback(() => {
    if (!projectId) return null;
    return fileTreeCache[projectId];
  }, [projectId, fileTreeCache]);

  const getOpenFolders = useCallback(() => {
    if (!projectId) return [];
    return openFolders[projectId] || [];
  }, [projectId, openFolders]);

  const handleToggleFolder = useCallback((path: string) => {
    if (!projectId) return;
    const wasOpen = (openFolders[projectId] || []).includes(path);
    toggleFolder(projectId, path);
    // Opening a folder that isn't loaded yet (pre-hydration): fetch just it.
    if (!wasOpen) {
      loadFolder(path);
    }
  }, [projectId, openFolders, toggleFolder, loadFolder]);

  const handleSetOpenFolders = useCallback((folders: string[]) => {
    if (projectId) {
      setOpenFolders(projectId, folders);
    }
  }, [projectId, setOpenFolders]);

  return {
    isLoading,
    treeData: getTreeData(),
    openFolders: getOpenFolders(),
    loadFileTree,
    applyFsChanges,
    toggleFolder: handleToggleFolder,
    setOpenFolders: handleSetOpenFolders,
  };
}
