import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { onOpenUrl, getCurrent } from '@tauri-apps/plugin-deep-link';
import { listen } from '@tauri-apps/api/event';
import { projectService } from '../services/projectService';
import type { ProjectGroup, SubProject } from '../types';

/**
 * Handles `mydocs://<project>/<relative/path>` deep links.
 *
 * The first segment names a PROJECT (a subproject) and the rest is the file
 * path relative to that project's root — e.g. a path you'd paste straight from
 * a Claude Code listing:
 *
 *   mydocs://aube_device/docs/reference/somefile.md
 *   mydocs://aube-mobile/README.md
 *
 * The project name is matched loosely against each subproject's slug, its
 * folder name (the last path component), and its title — case-insensitively
 * and ignoring separators — so `aube_device`, `aube-device` and `AubeDevice`
 * all resolve to the same project. Once resolved we navigate to the app's
 * `/:groupSlug/:subSlug/*` route, which selects the group + subproject and
 * opens the file. If nothing matches we report "project not found".
 *
 * For backwards compatibility the older `mydocs://<group>/<sub>/<path>` form is
 * still accepted when the first segment matches a group and the second a
 * subproject within it.
 */

/** Lowercase and strip separators/punctuation, so loose names compare equal. */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** The folder name of a project path (last non-empty path component). */
function folderName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

interface Resolved {
  group: ProjectGroup;
  sub: SubProject;
  /** File path relative to the project root (may be empty). */
  relPath: string;
}

/** Resolve `mydocs://…` to a group + subproject + relative path, or null. */
function resolve(url: string, groups: ProjectGroup[]): Resolved | null {
  const rest = url.replace(/^mydocs:\/\//i, '').replace(/^\/+/, '');
  const segments = rest.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const [first, ...tail] = segments;
  const wanted = normalize(first);

  // Primary form: first segment is a PROJECT. Match slug / folder / title.
  for (const group of groups) {
    for (const sub of group.subprojects) {
      const candidates = [sub.slug, folderName(sub.path), sub.title];
      if (candidates.some((c) => c && normalize(c) === wanted)) {
        return { group, sub, relPath: tail.join('/') };
      }
    }
  }

  // Back-compat form: <group>/<sub>/<path>.
  if (segments.length >= 2) {
    const group = groups.find((g) => normalize(g.slug) === wanted || normalize(g.title) === wanted);
    if (group) {
      const wantedSub = normalize(segments[1]);
      const sub = group.subprojects.find(
        (sp) => normalize(sp.slug) === wantedSub || normalize(folderName(sp.path)) === wantedSub || normalize(sp.title) === wantedSub,
      );
      if (sub) return { group, sub, relPath: segments.slice(2).join('/') };
    }
  }

  return null;
}

export function DeepLinkHandler() {
  const navigate = useNavigate();

  useEffect(() => {
    const handle = async (url: string) => {
      let groups: ProjectGroup[];
      try {
        groups = await projectService.fetchGroups();
      } catch (err) {
        console.error('Deep link: failed to load projects', err);
        return;
      }

      const match = resolve(url, groups);
      if (!match) {
        const name = url.replace(/^mydocs:\/\//i, '').replace(/^\/+/, '').split('/').filter(Boolean)[0] ?? url;
        console.error(`Deep link: project not found for "${url}"`);
        alert(`Project not found: "${name}"\n\nCould not resolve the link:\n${url}`);
        return;
      }

      const { group, sub, relPath } = match;
      navigate(`/${group.slug}/${sub.slug}${relPath ? `/${relPath}` : ''}`);
    };

    let unlistenOpen: (() => void) | undefined;
    let unlistenForwarded: (() => void) | undefined;
    let unlistenHttp: (() => void) | undefined;

    // The local HTTP server (http://mydocs.localhost:6090/open?p=…) resolves the
    // path on the Rust side and emits the matched project + relative path; we
    // just navigate to it.
    listen<{ groupSlug: string; subSlug: string; relPath: string }>('open-path', (e) => {
      const { groupSlug, subSlug, relPath } = e.payload;
      if (!groupSlug || !subSlug) return;
      navigate(`/${groupSlug}/${subSlug}${relPath ? `/${relPath}` : ''}`);
    })
      .then((fn) => {
        unlistenHttp = fn;
      })
      .catch(() => {});

    // URL the app was cold-started with (launched via the link).
    getCurrent()
      .then((urls) => {
        if (urls && urls.length) handle(urls[0]);
      })
      .catch(() => {});

    // URLs delivered while the app is already running (macOS via the OS).
    onOpenUrl((urls) => urls.forEach(handle))
      .then((fn) => {
        unlistenOpen = fn;
      })
      .catch(() => {});

    // URLs forwarded by the single-instance plugin from a second launch's
    // argv (Windows/Linux).
    listen<string[]>('deep-link-urls', (e) => e.payload.forEach(handle))
      .then((fn) => {
        unlistenForwarded = fn;
      })
      .catch(() => {});

    return () => {
      unlistenOpen?.();
      unlistenForwarded?.();
      unlistenHttp?.();
    };
  }, [navigate]);

  return null;
}
