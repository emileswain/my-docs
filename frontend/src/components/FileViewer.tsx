import { useRef, useState, useEffect, useMemo, useCallback } from 'react';
import { detectTestReport } from '../testreports';
import { useProjectStore } from '../store/useProjectStore';
import { useAppStore } from '../store/useAppStore';
import { FileViewerHeader } from './FileViewerHeader';
import { MarkdownViewer } from './viewers/MarkdownViewer';
import { JsonViewer } from './viewers/JsonViewer';
import { YamlViewer } from './viewers/YamlViewer';
import { MermaidViewer } from './viewers/MermaidViewer';
import { MermaidModal } from './viewers/MermaidModal';
import { XmlViewer } from './viewers/XmlViewer';
import { TestReportViewer } from './viewers/TestReportViewer';
import { RawViewer } from './viewers/RawViewer';
import { EditableRawViewer, type EditableRawViewerRef } from './viewers/EditableRawViewer';
import { useScrollPosition } from '../hooks/useScrollPosition';
import { fileService } from '../services/fileService';
import { addToFileHistory } from '../utils/fileHistory';

interface FileViewerProps {
  contentAreaRef: React.RefObject<HTMLDivElement | null>;
  onHistoryLoad?: (callback: (content: string) => void) => void;
  onNavigate?: (path: string, name: string) => void;
}

export function FileViewer({ contentAreaRef, onHistoryLoad, onNavigate }: FileViewerProps) {
  const editorRef = useRef<EditableRawViewerRef>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [fullscreenMermaid, setFullscreenMermaid] = useState<string | null>(null);

  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done'>('idle');

  const currentFile = useProjectStore((state) => state.currentFile);
  const currentFileName = useProjectStore((state) => state.currentFileName);
  const currentFileContent = useProjectStore((state) => state.currentFileContent);
  const currentProject = useProjectStore((state) => state.currentProject);
  const setCurrentFile = useProjectStore((state) => state.setCurrentFile);

  const showRaw = useAppStore((state) => state.showRaw);
  const setShowRaw = useAppStore((state) => state.setShowRaw);
  const currentHeading = useAppStore((state) => state.currentHeading);
  const setCurrentHeading = useAppStore((state) => state.setCurrentHeading);
  const notesPanelVisible = useAppStore((state) => state.notesPanelVisible);
  const setNotesPanelVisible = useAppStore((state) => state.setNotesPanelVisible);

  const darkMode = useAppStore((state) => state.darkMode);

  useScrollPosition(currentFile, contentAreaRef);

  const handleLoadHistory = (content: string) => {
    editorRef.current?.loadHistoricalContent(content);
  };

  useEffect(() => {
    if (onHistoryLoad) {
      onHistoryLoad(handleLoadHistory);
    }
  }, [onHistoryLoad]);

  const extension = currentFile ? currentFile.substring(currentFile.lastIndexOf('.')).toLowerCase() : '';
  const isMarkdown = extension === '.md' && !!currentFileContent?.html;
  const isJson = extension === '.json';
  const isYaml = extension === '.yml' || extension === '.yaml';
  const isMermaid = extension === '.mmd';
  const isXml = extension === '.xml';
  // Detect a test report (JUnit XML or Dart test JSON) from the raw content, in
  // the browser. The parser registry picks the right format by extension.
  const report = useMemo(
    () =>
      extension === '.xml' || extension === '.json'
        ? detectTestReport(currentFileContent?.content ?? '', extension)
        : null,
    [extension, currentFileContent?.content]
  );
  const isTestReport = !!report;
  const canToggleRaw = isMarkdown || isJson || isYaml || isMermaid || isXml || isTestReport;
  const canEdit = isMarkdown || isJson || isYaml;

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirty && showRaw && canEdit) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty, showRaw, canEdit]);

  const toggleView = () => {
    setShowRaw(!showRaw);
  };

  const handleSave = async (content: string) => {
    if (!currentFile || !currentProject) return;

    setIsSaving(true);
    try {
      await fileService.saveFile(currentFile, content);
      addToFileHistory(currentProject.id, currentFile, content);
      setShowRaw(false);
      console.log('File saved successfully');
    } catch (error) {
      console.error('Failed to save file:', error);
      throw error;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveClick = () => {
    editorRef.current?.triggerSave();
  };

  // Re-fetch the current file from disk, replacing the cached content. Guarded
  // against clobbering unsaved edits in the raw editor.
  const isEditingDirty = isDirty && showRaw && canEdit;
  const handleRefresh = useCallback(async () => {
    if (!currentFile || !currentFileName || isEditingDirty) return;
    setRefreshState('refreshing');
    try {
      const content = await fileService.fetchFileContent(currentFile);
      setCurrentFile(currentFile, currentFileName, content);
      setRefreshState('done');
      setTimeout(() => setRefreshState('idle'), 1500);
    } catch (error) {
      console.error('Failed to refresh file:', error);
      setRefreshState('idle');
    }
  }, [currentFile, currentFileName, isEditingDirty, setCurrentFile]);

  // Cmd/Ctrl+R reloads the open file instead of the whole webview.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        handleRefresh();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRefresh]);

  const renderContent = () => {
    if (!currentFileContent) return null;

    if (showRaw) {
      if (isTestReport) {
        // Raw source: XML as XML, the Dart JSON stream as plain text.
        return isXml
          ? <XmlViewer content={currentFileContent.content} />
          : <RawViewer content={currentFileContent.content} />;
      }
      if (canEdit && currentFile) {
        return (
          <EditableRawViewer
            ref={editorRef}
            content={currentFileContent.content}
            filePath={currentFile}
            onSave={handleSave}
            onDirtyChange={setIsDirty}
          />
        );
      }
      return <RawViewer content={currentFileContent.content} />;
    }

    // Test reports (JUnit XML / Dart JSON) take priority over the plain viewers.
    if (isTestReport) {
      return <TestReportViewer report={report!} />;
    }

    if (isMarkdown && currentFileContent.html) {
      return (
        <MarkdownViewer
          html={currentFileContent.html}
          contentAreaRef={contentAreaRef}
          onHeadingChange={setCurrentHeading}
          currentFile={currentFile}
          onNavigate={onNavigate}
        />
      );
    }

    if (isJson) {
      return <JsonViewer content={currentFileContent.content} />;
    }

    if (isYaml) {
      return <YamlViewer content={currentFileContent.content} />;
    }

    if (isMermaid) {
      return (
        <div
          style={{ height: '100%', width: '100%', cursor: 'pointer' }}
          onClick={() => setFullscreenMermaid(currentFileContent.content)}
        >
          <MermaidViewer content={currentFileContent.content} darkMode={darkMode} />
        </div>
      );
    }

    if (isXml) {
      return <XmlViewer content={currentFileContent.content} />;
    }

    return <RawViewer content={currentFileContent.content} />;
  };

  return (
    <div
      className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
      style={{ backgroundColor: 'var(--bg-secondary)' }}
    >
      <FileViewerHeader
        fileName={currentFileName || ''}
        currentHeading={currentHeading}
        canToggleRaw={canToggleRaw}
        showRaw={showRaw}
        onToggleRaw={toggleView}
        isDirty={isDirty && showRaw && canEdit}
        isSaving={isSaving}
        onSave={handleSaveClick}
        canEdit={canEdit}
        isTestReport={isTestReport}
        notesVisible={notesPanelVisible}
        onToggleNotes={() => setNotesPanelVisible(!notesPanelVisible)}
        onRefresh={handleRefresh}
        refreshState={refreshState}
      />

      <div
        ref={contentAreaRef}
        className="flex-1 overflow-y-auto p-6"
      >
        {!currentFile ? (
          <div
            className="flex items-center justify-center h-full"
            style={{ color: 'var(--text-tertiary)' }}
          >
            <div className="text-center">
              <i className="fas fa-file-alt text-6xl mb-4"></i>
              <p>Select a file to view its structure</p>
            </div>
          </div>
        ) : (
          renderContent()
        )}
      </div>

      {fullscreenMermaid && (
        <MermaidModal
          content={fullscreenMermaid}
          darkMode={darkMode}
          onClose={() => setFullscreenMermaid(null)}
        />
      )}
    </div>
  );
}
