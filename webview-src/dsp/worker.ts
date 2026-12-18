import { WorkerInMessage, WorkerOutMessage } from '../types-webview';
import { computeSpectrogram } from './stft';

self.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const { samples, config, sampleRate, useMel } = event.data;

  const result = computeSpectrogram(samples, config, sampleRate, useMel, (percent) => {
    const prog: WorkerOutMessage = { type: 'progress', percent };
    (self as unknown as Worker).postMessage(prog);
  });

  const resultMsg: WorkerOutMessage = {
    type: 'result',
    data: result.data,
    nFrames: result.nFrames,
    nBins: result.nBins,
    minVal: result.minVal,
    maxVal: result.maxVal,
  };
  (self as unknown as Worker).postMessage(resultMsg, [result.data.buffer]);
};
