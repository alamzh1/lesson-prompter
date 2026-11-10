import { contextBridge, ipcRenderer } from 'electron';
import { CaptureChannel, type AudioSource, type CaptureCommand, type CaptureReply } from '../shared/audio';

// Отдельный узкий мост окна захвата: ни настроек, ни ключей, ни окон. Только команды и кадры.
contextBridge.exposeInMainWorld('captureBridge', {
  onCommand: (cb: (command: CaptureCommand) => void) => ipcRenderer.on(CaptureChannel.command, (_event, command: CaptureCommand) => cb(command)),
  reply: (reply: CaptureReply) => ipcRenderer.send(CaptureChannel.reply, reply),
  pcm: (source: AudioSource, buffer: ArrayBuffer) => ipcRenderer.send(CaptureChannel.pcm, source, buffer),
  ended: (source: AudioSource) => ipcRenderer.send(CaptureChannel.ended, source),
});
