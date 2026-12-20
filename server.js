
// VIBEY Standalone AI Voice Backend
// Node.js 20+ | Render deployment
// Groq: Speech-to-text
// Gemini: AI replies + text-to-speech

const express = require('express');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 10000;

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const GROQ_STT_MODEL =
  process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';

const GEMINI_CHAT_MODEL =
  process.env.GEMINI_CHAT_MODEL || 'gemini-3.8-flash';

const GEMINI_TTS_MODEL =
  process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';

const GEMINI_VOICE = process.env.GEMINI_VOICE || 'Kore';

const DEVICE_TOKEN = process.env.DEVICE_TOKEN || '';

let latestDeviceEvent = {
  type: 'starting',
  at: Date.now()
};

let deviceState = {
  vibeyState: 'idle',
  language: 'en',
  antennaPattern: 'soft_pulse',
  antennaBrightness: 140,
  talkPulse: 0
};

// --------------------------------------------------
// DEVICE AUTHENTICATION
// --------------------------------------------------

function checkDevice(req, res, next) {
  if (!DEVICE_TOKEN) return next();

  const token = req.header('x-device-token');

  if (token !== DEVICE_TOKEN) {
    return res.status(401).json({
      error: 'Unauthorized device'
    });
  }

  next();
}

// --------------------------------------------------
// GROQ SPEECH-TO-TEXT
// --------------------------------------------------

async function transcribeAudio(wav) {
  if (!GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is missing on Render.');
  }

  const form = new FormData();

  form.append(
    'file',
    new Blob([wav], { type: 'audio/wav' }),
    'vibey-question.wav'
  );

  form.append('model', GROQ_STT_MODEL);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const response = await fetch(
    'https://api.groq.com/openai/v1/audio/transcriptions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`
      },
      body: form
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Groq transcription failed (${response.status}): ${
        data.error?.message || JSON.stringify(data)
      }`
    );
  }

  return String(data.text || '').trim();
}

// --------------------------------------------------
// GEMINI AI TEXT RESPONSE
// --------------------------------------------------

async function generateReply(transcript) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is missing on Render.');
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_CHAT_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{
            text:
              'You are Vibey, a friendly and helpful voice companion robot. ' +
              'Reply naturally and warmly. Keep spoken answers concise, ' +
              'ideally one or two short sentences. Reply in the same language ' +
              'as the user. If the user speaks Malayalam, reply in Malayalam.'
          }]
        },
        contents: [{
          role: 'user',
          parts: [{ text: transcript }]
        }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 120
        }
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Gemini chat failed (${response.status}): ${
        data.error?.message || JSON.stringify(data)
      }`
    );
  }

  const reply = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || '')
    .join('')
    .trim();

  if (!reply) {
    throw new Error('Gemini returned an empty reply.');
  }

  return reply;
}

// --------------------------------------------------
// GEMINI TEXT-TO-SPEECH
// Returns a complete WAV file
// --------------------------------------------------

async function generateSpeech(text) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is missing on Render.');
  }

  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/interactions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY
      },
      body: JSON.stringify({
        model: GEMINI_TTS_MODEL,

        input: [{
          type: 'user_input',
          content: [{
            type: 'text',
            text: text,
            annotations: [{
              type: 'speech_metadata',
              style: 'warm, friendly, cheerful and natural conversational speech'
            }]
          }]
        }],

        response_format: {
          type: 'audio'
        },

        generation_config: {
          speech_config: [{
            voice: GEMINI_VOICE
          }]
        }
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Gemini TTS failed (${response.status}): ${
        data.error?.message || JSON.stringify(data)
      }`
    );
  }

  // Interactions API returns audio inside model_output steps.
  const audioPart = (data.steps || [])
    .filter(step => step.type === 'model_output')
    .flatMap(step => step.content || [])
    .find(part => part.type === 'audio' && part.data);

  if (!audioPart?.data) {
    throw new Error('Gemini TTS returned no audio.');
  }

  const audioBuffer = Buffer.from(audioPart.data, 'base64');

  if (
    audioBuffer.length < 44 ||
    audioBuffer.subarray(0, 4).toString() !== 'RIFF' ||
    audioBuffer.subarray(8, 12).toString() !== 'WAVE'
  ) {
    throw new Error('Gemini returned an invalid WAV audio file.');
  }

  return audioBuffer;
}

// --------------------------------------------------
// BASIC ROUTES
// --------------------------------------------------

app.get('/', (_req, res) => {
  res.send('Vibey AI voice server is running.');
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'vibey-voice-server',
    providers: {
      groq: Boolean(GROQ_API_KEY),
      gemini: Boolean(GEMINI_API_KEY)
    }
  });
});

app.get('/api/hardware/state', checkDevice, (_req, res) => {
  res.json(deviceState);
});

app.post('/api/hardware/event', checkDevice, (req, res) => {
  const type = String(req.body?.type || 'unknown').slice(0, 40);

  latestDeviceEvent = {
    type,
    at: Date.now(),
    deviceId: req.body?.deviceId || 'vibey-robo-01'
  };

  if (type === 'wake' || type === 'heartbeat') {
    deviceState.vibeyState = 'idle';
  }

  if (type === 'poke') {
    deviceState.antennaPattern = 'happy_flash';
  }

  res.json({ ok: true });
});

// --------------------------------------------------
// MAIN VOICE CONVERSATION
// --------------------------------------------------

app.post('/api/hardware/converse', checkDevice, async (req, res) => {
  try {
    const audioBase64 = req.body?.audioBase64;

    if (
      typeof audioBase64 !== 'string' ||
      audioBase64.length < 100
    ) {
      return res.status(400).json({
        error: 'Missing or invalid audioBase64.'
      });
    }

    const wav = Buffer.from(audioBase64, 'base64');

    if (
      wav.length < 44 ||
      wav.subarray(0, 4).toString() !== 'RIFF' ||
      wav.subarray(8, 12).toString() !== 'WAVE'
    ) {
      return res.status(400).json({
        error: 'Audio must be a valid WAV file.'
      });
    }

    if (wav.length > 700000) {
      return res.status(413).json({
        error: 'Audio is too large.'
      });
    }

    deviceState.vibeyState = 'thinking';
    deviceState.antennaPattern = 'thinking_chase';

    // 1. Convert user's voice into text.
    const transcript = await transcribeAudio(wav);

    if (!transcript) {
      throw new Error(
        'Could not understand the audio. Please speak again.'
      );
    }

    // 2. Generate AI response.
    const reply = await generateReply(transcript);

    // 3. Keep spoken output short.
    const spokenReply = reply
      .split(/(?<=[.!?。])\s+/)
      .slice(0, 2)
      .join(' ')
      .slice(0, 420);

    // 4. Convert AI response into speech.
    const speechBuffer = await generateSpeech(spokenReply);

    deviceState.vibeyState = 'talking';
    deviceState.antennaPattern = 'talk_blink';
    deviceState.talkPulse += 1;

    latestDeviceEvent = {
      type: 'conversation',
      transcript,
      reply: spokenReply,
      at: Date.now()
    };

    // 5. Send the same response structure to ESP32.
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

    res.status(500).json({
      error: err.message || 'Voice conversation failed.'
    });

  } finally {
    deviceState.vibeyState = 'idle';
    deviceState.antennaPattern = 'soft_pulse';
  }
});

// --------------------------------------------------
// STANDALONE TTS TEST ROUTE
// --------------------------------------------------

app.get('/api/tts/raw', checkDevice, async (req, res) => {
  try {
    const text = String(
      req.query.text || 'Hello! I am Vibey.'
    ).slice(0, 300);

    const speechBuffer = await generateSpeech(text);

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');

    res.send(speechBuffer);

  } catch (err) {
    console.error('[tts]', err);

    res.status(500).send(
      'TTS failed: ' + (err.message || 'unknown error')
    );
  }
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Vibey voice server listening on ${PORT}`);

  console.log('Groq:', GROQ_API_KEY ? 'Configured' : 'MISSING');
  console.log('Gemini:', GEMINI_API_KEY ? 'Configured' : 'MISSING');
});
