// Vibey standalone voice backend for Render (no website/browser required)
// Node.js 20+; set OPENAI_API_KEY in Render Environment.

const express = require('express');
const OpenAI = require('openai');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.OPENAI_API_KEY;
const CHAT_MODEL = process.env.CHAT_MODEL || 'gpt-6.3-astra';
const TTS_MODEL = process.env.TTS_MODEL || 'gpt-4o-mini-tts';
const DEVICE_TOKEN = process.env.DEVICE_TOKEN || '';

const openai = API_KEY ? new OpenAI({ apiKey: API_KEY }) : null;
let latestDeviceEvent = { type: 'starting', at: Date.now() };
let deviceState = { vibeyState: 'idle', language: 'en', antennaPattern: 'soft_pulse', antennaBrightness: 140, talkPulse: 0 };

function checkDevice(req, res, next) {
  if (!DEVICE_TOKEN) return next();
  const token = req.header('x-device-token');
  if (token !== DEVICE_TOKEN) return res.status(401).json({ error: 'Unauthorized device' });
  next();
}

app.get('/', (_req, res) => res.status(200).send('Vibey voice server is running.'));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'vibey-voice-server' }));
app.get('/api/hardware/state', checkDevice, (_req, res) => res.json(deviceState));

app.post('/api/hardware/event', checkDevice, (req, res) => {
  const type = String(req.body?.type || 'unknown').slice(0, 40);
  latestDeviceEvent = { type, at: Date.now(), deviceId: req.body?.deviceId || 'vibey-robo-01' };
  if (type === 'wake' || type === 'heartbeat') deviceState.vibeyState = 'idle';
  if (type === 'poke') deviceState.antennaPattern = 'happy_flash';
  res.json({ ok: true });
});

app.post('/api/hardware/converse', checkDevice, async (req, res) => {
  try {
    if (!openai) return res.status(503).json({ error: 'OPENAI_API_KEY is not configured on Render.' });
    const audioBase64 = req.body?.audioBase64;
    if (typeof audioBase64 !== 'string' || audioBase64.length < 100) {
      return res.status(400).json({ error: 'Missing or invalid audioBase64.' });
    }

    const wav = Buffer.from(audioBase64, 'base64');
    if (wav.length < 44 || wav.subarray(0, 4).toString() !== 'RIFF' || wav.subarray(8, 12).toString() !== 'WAVE') {
      return res.status(400).json({ error: 'Audio must be a valid WAV file.' });
    }
    if (wav.length > 700000) return res.status(413).json({ error: 'Audio is too large.' });

    deviceState.vibeyState = 'thinking';
    deviceState.antennaPattern = 'thinking_chase';

    const { toFile } = require('openai/uploads');
    const audioFile = await toFile(wav, 'vibey-question.wav', { type: 'audio/wav' });
    const transcription = await openai.audio.transcriptions.create({
      model: 'gpt-transcribe',
      file: audioFile,
      response_format: 'json'
    });
    const transcript = String(transcription.text || '').trim();
    if (!transcript) throw new Error('Could not understand the audio. Please speak again.');

    const answer = await openai.responses.create({
      model: CHAT_MODEL,
      instructions: 'You are Vibey, a friendly, helpful voice companion robot. Reply naturally and warmly. Keep spoken answers concise, ideally one or two short sentences. Reply in the same language as the user. If the user speaks Malayalam, reply in Malayalam.',
      input: transcript,
      max_output_tokens: 100,
      store: false
    });
    const reply = String(answer.output_text || '').trim();
    if (!reply) throw new Error('AI returned an empty reply.');

    // Keep spoken output short so it fits comfortably in ESP32 RAM.
    const spokenReply = reply.split(/(?<=[.!?。])\s+/).slice(0, 2).join(' ').slice(0, 420);
    const speech = await openai.audio.speech.create({
      model: TTS_MODEL,
      voice: 'alloy',
      input: spokenReply,
      response_format: 'wav'
    });
    const speechBuffer = Buffer.from(await speech.arrayBuffer());

    deviceState.vibeyState = 'talking';
    deviceState.antennaPattern = 'talk_blink';
    deviceState.talkPulse += 1;
    latestDeviceEvent = { type: 'conversation', transcript, reply: spokenReply, at: Date.now() };

    res.json({
      transcript,
      reply: spokenReply,
      audioBase64: speechBuffer.toString('base64'),
      mimeType: 'audio/wav'
    });
  } catch (err) {
    console.error('[converse]', err);
    deviceState.vibeyState = 'idle';
    deviceState.antennaPattern = 'soft_pulse';
    res.status(500).json({ error: err.message || 'Voice conversation failed.' });
  } finally {
    deviceState.vibeyState = 'idle';
    deviceState.antennaPattern = 'soft_pulse';
  }
});

app.get('/api/tts/raw', checkDevice, async (req, res) => {
  try {
    if (!openai) return res.status(503).send('OPENAI_API_KEY is not configured.');
    const text = String(req.query.text || 'Hello! I am Vibey.').slice(0, 300);
    const speech = await openai.audio.speech.create({
      model: TTS_MODEL,
      voice: 'alloy',
      input: text,
      response_format: 'wav'
    });
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(await speech.arrayBuffer()));
  } catch (err) {
    console.error('[tts]', err);
    res.status(500).send('TTS failed: ' + (err.message || 'unknown error'));
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Vibey voice server listening on ${PORT}`);
  if (!API_KEY) console.warn('OPENAI_API_KEY is missing. Add it in Render Environment.');
});
