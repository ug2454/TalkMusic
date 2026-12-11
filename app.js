const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MAJOR_SCALE_OFFSETS = [0, 2, 4, 5, 7, 9, 11];
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const BPM = 120;
const PPQ = 480;
const VOWELS = new Set(["a", "e", "i", "o", "u"]);
const NOTE_REGEX = /^[A-G](#|b)?-?\d$/;

const els = {
  transcript: document.getElementById("transcript"),
  convertBtn: document.getElementById("convertBtn"),
  playBtn: document.getElementById("playBtn"),
  arrangeBtn: document.getElementById("arrangeBtn"),
  playBandBtn: document.getElementById("playBandBtn"),
  stopBtn: document.getElementById("stopBtn"),
  downloadBtn: document.getElementById("downloadBtn"),
  sequence: document.getElementById("sequence"),
  arrangement: document.getElementById("arrangement"),
  styleHint: document.getElementById("styleHint"),
  mapping: document.getElementById("mapping"),
  status: document.getElementById("status"),
  chatLog: document.getElementById("chatLog"),
  chatInput: document.getElementById("chatInput"),
  sendBtn: document.getElementById("sendBtn"),
  speedSlider: document.getElementById("speedSlider"),
  speedValue: document.getElementById("speedValue"),
  slowBtn: document.getElementById("slowBtn"),
  fastBtn: document.getElementById("fastBtn"),
  fasterBtn: document.getElementById("fasterBtn"),
};

let currentEvents = [];
let currentArrangement = null;
let audioCtx = null;
let activeNodes = [];
let stopRequested = false;
let chatHistory = [];
let playbackSpeed = 1;
let bandReady = false;
let band = null;

function midiToNoteName(midi) {
  const note = NOTE_NAMES[midi % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${note}${octave}`;
}

function letterToMidi(letter) {
  const idx = LETTERS.indexOf(letter);
  if (idx === -1) return null;
  const octave = Math.floor(idx / MAJOR_SCALE_OFFSETS.length);
  const degree = idx % MAJOR_SCALE_OFFSETS.length;
  return 60 + octave * 12 + MAJOR_SCALE_OFFSETS[degree];
}

function renderMapping() {
  const rows = [];
  for (const ch of LETTERS) {
    rows.push(`${ch} -> ${midiToNoteName(letterToMidi(ch))}`);
  }
  els.mapping.innerHTML = rows.map((r) => `<div>${r}</div>`).join("");
}

function textToEvents(text) {
  const raw = text.toLowerCase();
  const events = [];

  for (const ch of raw) {
    if (ch === " ") {
      events.push({ type: "rest", duration: 0.2, source: "space" });
      continue;
    }
    if (ch === "\n") {
      events.push({ type: "rest", duration: 0.35, source: "newline" });
      continue;
    }

    const midi = letterToMidi(ch);
    if (midi === null) continue;

    const duration = VOWELS.has(ch) ? 0.45 : 0.24;
    const velocity = VOWELS.has(ch) ? 96 : 78;

    const prev = events[events.length - 1];
    if (prev && prev.type === "note" && prev.midi === midi) {
      prev.duration += duration;
      prev.source += ch;
      continue;
    }

    events.push({ type: "note", midi, duration, velocity, source: ch });
  }

  return events;
}

function summarizeEvents(events) {
  if (!events.length) return "(no notes generated)";
  let t = 0;
  return events
    .map((event) => {
      const at = t.toFixed(2).padStart(6, " ");
      t += event.duration;
      if (event.type === "rest") return `${at}s  REST  (${event.duration.toFixed(2)}s)`;
      return `${at}s  ${midiToNoteName(event.midi).padEnd(4, " ")} (${event.duration.toFixed(
        2
      )}s, vel:${event.velocity})  [${event.source}]`;
    })
    .join("\n");
}

function summarizeArrangement(arrangement) {
  if (!arrangement) return "(no arrangement generated)";
  const lines = [
    `Tempo: ${arrangement.tempo} BPM`,
    `Key: ${arrangement.key}`,
    `Style: ${arrangement.style}`,
    `Length: ${arrangement.lengthBeats} beats`,
    "",
  ];

  for (const track of arrangement.tracks || []) {
    lines.push(`${track.name} [${track.instrument}] - ${track.events.length} events`);
    for (const event of track.events.slice(0, 20)) {
      lines.push(
        `  beat:${event.beat.toFixed(2)} dur:${event.duration.toFixed(2)} note:${event.note} vel:${event.velocity.toFixed(
          2
        )}`
      );
    }
    if (track.events.length > 20) lines.push("  ...");
    lines.push("");
  }

  return lines.join("\n");
}

function frequencyFromMidi(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

async function playEvents(events) {
  if (!events.length) {
    setStatus("Nothing to play. Convert some text first.");
    return;
  }

  stopAllPlayback();
  stopRequested = false;
  audioCtx = audioCtx || new AudioContext();

  const startAt = audioCtx.currentTime + 0.04;
  let cursor = startAt;

  for (const event of events) {
    const effectiveDuration = event.duration / playbackSpeed;

    if (event.type === "rest") {
      cursor += effectiveDuration;
      continue;
    }

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc.type = "sine";
    osc.frequency.value = frequencyFromMidi(event.midi);

    const amp = Math.min(0.24, event.velocity / 520);
    gain.gain.setValueAtTime(0.0001, cursor);
    gain.gain.exponentialRampToValueAtTime(amp, cursor + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, cursor + effectiveDuration);

    osc.connect(gain).connect(audioCtx.destination);
    osc.start(cursor);
    osc.stop(cursor + effectiveDuration + 0.03);

    activeNodes.push({ osc });
    cursor += effectiveDuration;
  }

  setStatus(`Playing letter-melody at ${playbackSpeed.toFixed(1)}x...`);
  const totalMs = (cursor - startAt) * 1000;

  setTimeout(() => {
    if (!stopRequested) setStatus("Playback complete.");
  }, totalMs + 40);
}

function numberToVlq(value) {
  let buffer = value & 0x7f;
  const bytes = [];

  while ((value >>= 7)) {
    buffer <<= 8;
    buffer |= (value & 0x7f) | 0x80;
  }

  while (true) {
    bytes.push(buffer & 0xff);
    if (buffer & 0x80) buffer >>= 8;
    else break;
  }

  return bytes;
}

function textToMidiBytes(events) {
  const ticksPerSecond = (PPQ * BPM) / 60;
  const track = [];

  track.push(...numberToVlq(0), 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20);

  let pendingDelta = 0;

  for (const event of events) {
    const ticks = Math.max(1, Math.round(event.duration * ticksPerSecond));

    if (event.type === "rest") {
      pendingDelta += ticks;
      continue;
    }

    const velocity = Math.max(1, Math.min(127, event.velocity));

    track.push(...numberToVlq(pendingDelta), 0x90, event.midi, velocity);
    track.push(...numberToVlq(ticks), 0x80, event.midi, 0x00);
    pendingDelta = 0;
  }

  track.push(...numberToVlq(pendingDelta), 0xff, 0x2f, 0x00);

  const header = [
    0x4d,
    0x54,
    0x68,
    0x64,
    0x00,
    0x00,
    0x00,
    0x06,
    0x00,
    0x00,
    0x00,
    0x01,
    (PPQ >> 8) & 0xff,
    PPQ & 0xff,
  ];

  const trackLength = track.length;
  const trackHeader = [
    0x4d,
    0x54,
    0x72,
    0x6b,
    (trackLength >> 24) & 0xff,
    (trackLength >> 16) & 0xff,
    (trackLength >> 8) & 0xff,
    trackLength & 0xff,
  ];

  return new Uint8Array([...header, ...trackHeader, ...track]);
}

function setStatus(msg) {
  els.status.textContent = msg;
}

function handleConvert() {
  const text = els.transcript.value || "";
  currentEvents = textToEvents(text);
  els.sequence.textContent = summarizeEvents(currentEvents);

  const notes = currentEvents.filter((e) => e.type === "note").length;
  const rests = currentEvents.filter((e) => e.type === "rest").length;
  setStatus(`Converted: ${notes} notes, ${rests} rests.`);
}

function handleDownload() {
  if (!currentEvents.length) {
    setStatus("Nothing to export. Convert text first.");
    return;
  }

  const midiBytes = textToMidiBytes(currentEvents);
  const blob = new Blob([midiBytes], { type: "audio/midi" });
  const url = URL.createObjectURL(blob);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const a = document.createElement("a");
  a.href = url;
  a.download = `talkmusic-${stamp}.mid`;
  document.body.appendChild(a);
  a.click();
  a.remove();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus("MIDI downloaded.");
}

function setPlaybackSpeed(speed) {
  playbackSpeed = Math.max(0.5, Math.min(2.5, speed));
  els.speedSlider.value = String(Math.round(playbackSpeed * 100));
  els.speedValue.textContent = `${playbackSpeed.toFixed(1)}x`;
}

function addChatMessage(role, text) {
  const msg = document.createElement("div");
  msg.className = `chat-msg ${role}`;
  msg.textContent = text;
  els.chatLog.appendChild(msg);
  els.chatLog.scrollTop = els.chatLog.scrollHeight;
}

async function sendChat() {
  const message = els.chatInput.value.trim();
  if (!message) return;

  els.chatInput.value = "";
  addChatMessage("user", message);

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, history: chatHistory }),
    });

    const data = await response.json();
    if (!response.ok) {
      const errText = data && data.error ? data.error : "Request failed";
      addChatMessage("assistant", `Error: ${errText}`);
      return;
    }

    const reply = data && typeof data.reply === "string" ? data.reply : "No response text.";
    addChatMessage("assistant", reply);

    chatHistory.push({ role: "user", content: message });
    chatHistory.push({ role: "assistant", content: reply });
    chatHistory = chatHistory.slice(-20);
  } catch (error) {
    addChatMessage("assistant", `Network error: ${error.message}`);
  }
}

async function ensureBandReady() {
  if (!window.Tone) {
    setStatus("Tone.js failed to load.");
    return false;
  }
  if (bandReady) return true;

  try {
    await Tone.start();

    const master = new Tone.Gain(0.9).toDestination();

    const guitar = new Tone.Sampler({
      urls: {
        C3: "C3.mp3",
        E3: "E3.mp3",
        G3: "G3.mp3",
        C4: "C4.mp3",
        E4: "E4.mp3",
        G4: "G4.mp3",
      },
      baseUrl: "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/acoustic_guitar_nylon-mp3/",
      release: 1.3,
    }).connect(master);

    const violin = new Tone.Sampler({
      urls: {
        C4: "C4.mp3",
        E4: "E4.mp3",
        G4: "G4.mp3",
        C5: "C5.mp3",
        E5: "E5.mp3",
      },
      baseUrl: "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/violin-mp3/",
      release: 1.6,
    }).connect(master);

    const bass = new Tone.Sampler({
      urls: {
        C2: "C2.mp3",
        E2: "E2.mp3",
        G2: "G2.mp3",
        A2: "A2.mp3",
      },
      baseUrl: "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/acoustic_bass-mp3/",
      release: 0.9,
    }).connect(master);

    const piano = new Tone.Sampler({
      urls: {
        C3: "C3.mp3",
        E3: "E3.mp3",
        G3: "G3.mp3",
        C4: "C4.mp3",
        E4: "E4.mp3",
        G4: "G4.mp3",
      },
      baseUrl: "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/acoustic_grand_piano-mp3/",
      release: 1.2,
    }).connect(master);

    const synth = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: "sawtooth" },
      envelope: { attack: 0.01, decay: 0.2, sustain: 0.35, release: 0.8 },
    }).connect(master);

    const drums = new Tone.Players({
      kick: "https://tonejs.github.io/audio/drum-samples/CR78/kick.mp3",
      snare: "https://tonejs.github.io/audio/drum-samples/CR78/snare.mp3",
      hihat: "https://tonejs.github.io/audio/drum-samples/CR78/hihat.mp3",
      openhat: "https://tonejs.github.io/audio/drum-samples/CR78/hihat-open.mp3",
      clap: "https://tonejs.github.io/audio/drum-samples/CR78/clap.mp3",
      tom: "https://tonejs.github.io/audio/drum-samples/CR78/tom.mp3",
    }).connect(master);

    band = { guitar, violin, bass, piano, synth, drums };

    await Tone.loaded();
    bandReady = true;
    return true;
  } catch (error) {
    setStatus(`Instrument load failed: ${error.message}`);
    return false;
  }
}

function trackSynth(instrument) {
  if (!band) return null;
  const key = (instrument || "").toLowerCase();
  if (key.includes("drum")) return "drums";
  if (key.includes("guitar")) return "guitar";
  if (key.includes("violin") || key.includes("string")) return "violin";
  if (key.includes("bass")) return "bass";
  if (key.includes("synth")) return "synth";
  if (key.includes("piano") || key.includes("keys")) return "piano";
  return "piano";
}

function normalizeDrumToken(note) {
  const value = String(note || "").toLowerCase();
  if (value.includes("snare")) return "snare";
  if (value.includes("open")) return "openhat";
  if (value.includes("hat") || value.includes("hh")) return "hihat";
  if (value.includes("clap")) return "clap";
  if (value.includes("tom")) return "tom";
  return "kick";
}

async function playArrangement() {
  if (!currentArrangement || !Array.isArray(currentArrangement.tracks) || !currentArrangement.tracks.length) {
    setStatus("No arrangement yet. Click Arrange with AI first.");
    return;
  }

  const ok = await ensureBandReady();
  if (!ok) return;

  stopAllPlayback();
  stopRequested = false;

  const beatSeconds = (60 / currentArrangement.tempo) / playbackSpeed;
  const startAt = Tone.now() + 0.07;
  let maxEnd = startAt;

  for (const track of currentArrangement.tracks) {
    const instrumentKey = trackSynth(track.instrument);

    for (const event of track.events || []) {
      const beat = Number(event.beat) || 0;
      const durationBeats = Math.max(0.1, Number(event.duration) || 1);
      const velocity = Math.max(0.1, Math.min(1, Number(event.velocity) || 0.8));
      const when = startAt + beat * beatSeconds;
      const durationSeconds = durationBeats * beatSeconds;

      if (instrumentKey === "drums") {
        const drum = normalizeDrumToken(event.note);
        const player = band.drums.player(drum);
        player.volume.value = Tone.gainToDb(Math.min(1, velocity));
        player.start(when);
      } else {
        const note = typeof event.note === "string" && NOTE_REGEX.test(event.note) ? event.note : "C4";
        const synth = band[instrumentKey] || band.piano;
        if (synth && typeof synth.triggerAttackRelease === "function") {
          synth.triggerAttackRelease(note, durationSeconds, when, velocity);
        }
      }

      maxEnd = Math.max(maxEnd, when + durationSeconds);
    }
  }

  setStatus(
    `Playing full band: ${currentArrangement.style} in ${currentArrangement.key}, ${currentArrangement.tempo} BPM at ${playbackSpeed.toFixed(
      1
    )}x`
  );

  setTimeout(() => {
    if (!stopRequested) setStatus("Full-band playback complete.");
  }, Math.max(100, (maxEnd - Tone.now()) * 1000 + 100));
}

function stopAllPlayback() {
  stopRequested = true;

  for (const node of activeNodes) {
    try {
      node.osc.stop();
    } catch {
      // Node can already be stopped.
    }
  }
  activeNodes = [];

  if (band) {
    try {
      band.guitar.releaseAll();
      band.violin.releaseAll();
      band.bass.releaseAll();
      band.piano.releaseAll();
      band.synth.releaseAll();
      for (const key of ["kick", "snare", "hihat", "openhat", "clap", "tom"]) {
        try {
          band.drums.player(key).stop();
        } catch {
          // player may not be active
        }
      }
    } catch {
      // no-op
    }
  }
}

async function arrangeWithAi() {
  const transcript = (els.transcript.value || "").trim();
  if (!transcript) {
    setStatus("Add transcript text first so AI can arrange it.");
    return;
  }

  setStatus("Generating multi-track arrangement with AI...");

  try {
    const response = await fetch("/api/arrange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript, styleHint: els.styleHint.value || "" }),
    });

    const data = await response.json();
    if (!response.ok) {
      setStatus(data && data.error ? data.error : "Arrange request failed.");
      return;
    }

    if (!data || !data.arrangement) {
      setStatus("No arrangement returned.");
      return;
    }

    currentArrangement = data.arrangement;
    els.arrangement.textContent = summarizeArrangement(currentArrangement);
    setStatus(
      `Arrangement ready: ${currentArrangement.tracks.length} tracks at ${currentArrangement.tempo} BPM.`
    );
  } catch (error) {
    setStatus(`Arrange failed: ${error.message}`);
  }
}

els.convertBtn.addEventListener("click", handleConvert);
els.playBtn.addEventListener("click", () => playEvents(currentEvents));
els.arrangeBtn.addEventListener("click", arrangeWithAi);
els.playBandBtn.addEventListener("click", playArrangement);
els.stopBtn.addEventListener("click", () => {
  stopAllPlayback();
  setStatus("Playback stopped.");
});
els.downloadBtn.addEventListener("click", handleDownload);
els.sendBtn.addEventListener("click", sendChat);
els.speedSlider.addEventListener("input", (event) => {
  const value = Number(event.target.value) / 100;
  setPlaybackSpeed(value);
});
els.slowBtn.addEventListener("click", () => setPlaybackSpeed(0.8));
els.fastBtn.addEventListener("click", () => setPlaybackSpeed(1.5));
els.fasterBtn.addEventListener("click", () => setPlaybackSpeed(2.0));
els.chatInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    sendChat();
  }
});

renderMapping();
setPlaybackSpeed(1);
addChatMessage("assistant", "I am ready. Ask me anything about your text-to-music idea.");
