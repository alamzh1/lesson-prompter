import { contextBridge, ipcRenderer } from 'electron';
import type { AudioLevel, AudioState } from '../shared/audio';
import type { SessionState } from '../shared/session';
import type { SttEvent, SttState } from '../shared/stt';
import type { GigaamInstallResult, GigaamProgress } from '../shared/gigaam';
import type { WhisperProgress } from '../shared/whisper';
import {
  IpcChannel,
  type Api,
  type CheckResult,
  type HintChunk,
  type HintDone,
  type HintFailure,
  type HintRecord,
  type HintScreen,
  type HotkeyAction,
  type InterviewChunk,
  type InterviewState,
  type NotesState,
  type PublicSettings,
  type WindowState,
} from '../shared/ipc';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: Api = {
  getWindowState: () => ipcRenderer.invoke(IpcChannel.getWindowState),
  setOpacity: (percent) => ipcRenderer.invoke(IpcChannel.setOpacity, percent),
  hideWindow: () => ipcRenderer.invoke(IpcChannel.hideWindow),
  runCheck: () => ipcRenderer.invoke(IpcChannel.runCheck),
  getLastCheck: () => ipcRenderer.invoke(IpcChannel.getLastCheck),
  onWindowState: (cb) => subscribe<WindowState>(IpcChannel.windowState, cb),
  onCheckResult: (cb) => subscribe<CheckResult>(IpcChannel.checkResult, cb),

  hintRequest: (request) => ipcRenderer.invoke(IpcChannel.hintRequest, request),
  hintCancel: (hintId) => ipcRenderer.invoke(IpcChannel.hintCancel, hintId),
  hintEndSession: () => ipcRenderer.invoke(IpcChannel.hintEndSession),
  hintHistory: () => ipcRenderer.invoke(IpcChannel.hintHistory),
  onHintStarted: (cb) => subscribe<HintRecord>(IpcChannel.hintStarted, cb),
  onHintScreen: (cb) => subscribe<HintScreen>(IpcChannel.hintScreen, cb),
  onHintChunk: (cb) => subscribe<HintChunk>(IpcChannel.hintChunk, cb),
  onHintDone: (cb) => subscribe<HintDone>(IpcChannel.hintDone, cb),
  onHintError: (cb) => subscribe<HintFailure>(IpcChannel.hintError, cb),
  onHotkey: (cb) => subscribe<HotkeyAction>(IpcChannel.hotkey, cb),

  focusInput: () => ipcRenderer.invoke(IpcChannel.focusInput),
  releaseFocus: () => ipcRenderer.invoke(IpcChannel.releaseFocus),
  openSettings: () => ipcRenderer.invoke(IpcChannel.openSettings),
  closeSettings: () => ipcRenderer.invoke(IpcChannel.closeSettings),
  getSettings: () => ipcRenderer.invoke(IpcChannel.getSettings),
  setSettings: (patch) => ipcRenderer.invoke(IpcChannel.setSettings, patch),
  onSettings: (cb) => subscribe<PublicSettings>(IpcChannel.settingsChanged, cb),
  saveApiKey: (key) => ipcRenderer.invoke(IpcChannel.saveApiKey, key),
  deleteApiKey: () => ipcRenderer.invoke(IpcChannel.deleteApiKey),

  notesState: () => ipcRenderer.invoke(IpcChannel.notesState),
  notesPickFile: () => ipcRenderer.invoke(IpcChannel.notesPickFile),
  notesOpenRecent: (path) => ipcRenderer.invoke(IpcChannel.notesOpenRecent, path),
  notesRecent: () => ipcRenderer.invoke(IpcChannel.notesRecent),
  notesEdit: (text) => ipcRenderer.invoke(IpcChannel.notesEdit, text),
  notesSetEditing: (editing) => ipcRenderer.invoke(IpcChannel.notesSetEditing, editing),
  notesSetPosition: (position) => ipcRenderer.invoke(IpcChannel.notesSetPosition, position),
  notesToggleMark: (key) => ipcRenderer.invoke(IpcChannel.notesToggleMark, key),
  notesResolveConflict: (choice) => ipcRenderer.invoke(IpcChannel.notesResolveConflict, choice),
  onNotesState: (cb) => subscribe<NotesState>(IpcChannel.notesChanged, cb),

  audioDevices: () => ipcRenderer.invoke(IpcChannel.audioDevices),
  audioState: () => ipcRenderer.invoke(IpcChannel.audioGetState),
  audioToggle: (on) => ipcRenderer.invoke(IpcChannel.audioToggle, on),
  onAudioState: (cb) => subscribe<AudioState>(IpcChannel.audioState, cb),
  onAudioLevel: (cb) => subscribe<AudioLevel>(IpcChannel.audioLevel, cb),

  whisperPlan: () => ipcRenderer.invoke(IpcChannel.whisperPlan),
  whisperInstall: (request) => ipcRenderer.invoke(IpcChannel.whisperInstall, request),
  onWhisperProgress: (cb) => subscribe<WhisperProgress>(IpcChannel.whisperProgress, cb),
  gigaamPlan: () => ipcRenderer.invoke(IpcChannel.gigaamPlan),
  gigaamInstall: (request) => ipcRenderer.invoke(IpcChannel.gigaamInstall, request),
  gigaamCancel: () => ipcRenderer.invoke(IpcChannel.gigaamCancel),
  onGigaamProgress: (cb) => subscribe<GigaamProgress>(IpcChannel.gigaamProgress, cb),
  onGigaamResult: (cb) => subscribe<GigaamInstallResult>(IpcChannel.gigaamResult, cb),
  saveSttKey: (provider, key) => ipcRenderer.invoke(IpcChannel.saveSttKey, provider, key),
  deleteSttKey: (provider) => ipcRenderer.invoke(IpcChannel.deleteSttKey, provider),
  sttState: () => ipcRenderer.invoke(IpcChannel.sttGetState),
  sttTranscript: () => ipcRenderer.invoke(IpcChannel.sttTranscript),
  onSttState: (cb) => subscribe<SttState>(IpcChannel.sttState, cb),
  onSttPartial: (cb) => subscribe<SttEvent>(IpcChannel.sttPartial, cb),
  onSttFinal: (cb) => subscribe<SttEvent>(IpcChannel.sttFinal, cb),

  sessionState: () => ipcRenderer.invoke(IpcChannel.sessionGetState),
  sessionStart: (discard) => ipcRenderer.invoke(IpcChannel.sessionStart, discard === true),
  lessonUnsaved: () => ipcRenderer.invoke(IpcChannel.lessonUnsaved),
  takeStartupNotice: () => ipcRenderer.invoke(IpcChannel.takeStartupNotice),
  saveErrorReport: () => ipcRenderer.invoke(IpcChannel.saveErrorReport),
  sessionStop: () => ipcRenderer.invoke(IpcChannel.sessionStop),
  sessionExpand: () => ipcRenderer.invoke(IpcChannel.sessionExpand),
  sessionCollapse: () => ipcRenderer.invoke(IpcChannel.sessionCollapse),
  sessionSetAnswerOpen: (open) => ipcRenderer.invoke(IpcChannel.sessionSetAnswerOpen, open),
  sessionSetPreview: (has) => ipcRenderer.invoke(IpcChannel.sessionSetPreview, has),
  sessionCost: () => ipcRenderer.invoke(IpcChannel.sessionCost),
  onSessionState: (cb) => subscribe<SessionState>(IpcChannel.sessionState, cb),

  saveHotkeys: (change) => ipcRenderer.invoke(IpcChannel.saveHotkeys, change),
  permissions: () => ipcRenderer.invoke(IpcChannel.permissions),
  requestMicrophone: () => ipcRenderer.invoke(IpcChannel.requestMicrophone),
  audioTest: () => ipcRenderer.invoke(IpcChannel.audioTest),
  exportLesson: () => ipcRenderer.invoke(IpcChannel.exportLesson),
  exportPickDir: () => ipcRenderer.invoke(IpcChannel.exportPickDir),
  clearHistory: () => ipcRenderer.invoke(IpcChannel.clearHistory),
  openWizard: () => ipcRenderer.invoke(IpcChannel.openWizard),
  onWizardOpen: (cb) => subscribe<undefined>(IpcChannel.wizardOpened, () => cb()),
  onHistoryCleared: (cb) => subscribe<undefined>(IpcChannel.historyCleared, () => cb()),

  interviewGetState: () => ipcRenderer.invoke(IpcChannel.interviewGetState),
  interviewGenerate: (request) => ipcRenderer.invoke(IpcChannel.interviewGenerate, request),
  interviewCancel: () => ipcRenderer.invoke(IpcChannel.interviewCancel),
  interviewCopy: () => ipcRenderer.invoke(IpcChannel.interviewCopy),
  interviewSetRole: (id, role) => ipcRenderer.invoke(IpcChannel.interviewSetRole, id, role),
  onInterviewState: (cb) => subscribe<InterviewState>(IpcChannel.interviewState, cb),
  onInterviewChunk: (cb) => subscribe<InterviewChunk>(IpcChannel.interviewChunk, cb),
};

contextBridge.exposeInMainWorld('api', api);
