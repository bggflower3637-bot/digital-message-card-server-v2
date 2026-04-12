const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const OpenAI = require("openai");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { sendVideoReadyEmail, sendVideoFailedEmail } = require("./email");

dotenv.config();

const app = express();
const port = process.env.PORT || 10000;

const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE_PATH = process.env.FFPROBE_PATH || "ffprobe";

const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const HEYGEN_BASE_URL = (process.env.HEYGEN_BASE_URL || "https://api.heygen.com").replace(/\/$/, "");
const HEYGEN_API_KEY = process.env.HEYGEN_API_KEY || "";
const SUBTITLE_SHIFT_SECONDS = Number(process.env.SUBTITLE_SHIFT_SECONDS || 0.20);
const HEYGEN_POLL_TIMEOUT_MS = Number(process.env.HEYGEN_POLL_TIMEOUT_MS || 420000);

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

if (!process.env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing");
}

if (!PUBLIC_BASE_URL) {
  console.error("PUBLIC_BASE_URL is missing");
}

if (!HEYGEN_API_KEY) {
  console.error("HEYGEN_API_KEY is missing");
}

const uploadsDir = path.join(__dirname, "uploads");
const outputsDir = path.join(__dirname, "outputs");

fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(outputsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || ".jpg";
    cb(null, Date.now() + "_" + Math.random().toString(36).slice(2) + ext);
  }
});

const upload = multer({ storage });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/outputs", express.static(outputsDir));
app.use("/uploads", express.static(uploadsDir));

// =========================
// job store
// =========================
const jobs = {};

function createJob(jobId, initial = {}) {
  jobs[jobId] = {
    jobId,
    ok: true,
    status: "queued",
    step: "queued",
    progress: 0,
    mode: null,
    voice: null,
    tone: null,
    email: null,
    script: null,
    video_url: null,
    email_sent: false,
    email_error: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...initial
  };
}

function updateJob(jobId, patch = {}) {
  if (!jobs[jobId]) return;
  jobs[jobId] = {
    ...jobs[jobId],
    ...patch,
    updatedAt: new Date().toISOString()
  };
}

const S3_ASSETS = {
  video: {
    warm: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/backgrounds/warm.mp4",
    romantic: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/backgrounds/romantic.mp4",
    sympathy: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/backgrounds/sympathy.mp4",
  },
  music: {
    warm: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/music/warm.mp3",
    romantic: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/music/romantic.mp3",
    sympathy: "https://digital-message-card-storage-123.s3.us-east-2.amazonaws.com/music/sympathy.mp3",
  }
};

function getVideoUrlByTone(tone) {
  const key = String(tone || "").trim().toLowerCase();
  return S3_ASSETS.video[key] || S3_ASSETS.video.warm;
}

function getMusicUrlByTone(tone) {
  const key = String(tone || "").trim().toLowerCase();
  return S3_ASSETS.music[key] || S3_ASSETS.music.warm;
}

function getVoiceByGender(gender) {
  switch (String(gender || "").trim().toLowerCase()) {
    case "male":
      return "ash";
    case "female":
      return "nova";
    default:
      return "nova";
  }
}

function getModeLabel(hasPhoto) {
  return hasPhoto ? "photo" : "background";
}

function splitSentences(text) {
  return String(text)
    .replace(/\r/g, " ")
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?ã€‚ï¼ï¼Ÿ]|ë‹¤\.|ìš”\.|ì£ \.|ë„¤\.|ê¹Œ\.)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatSrtTime(totalSeconds) {
  const ms = Math.max(0, Math.round(totalSeconds * 1000));
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;

  return [
    String(hours).padStart(2, "0"),
    String(minutes).padStart(2, "0"),
    String(seconds).padStart(2, "0"),
  ].join(":") + "," + String(millis).padStart(3, "0");
}

function shiftSrtEarlier(inputPath, outputPath, shiftSeconds = SUBTITLE_SHIFT_SECONDS) {
  if (!fs.existsSync(inputPath)) {
    throw new Error("SRT íŒŒì¼ ì—†ìŒ: " + inputPath);
  }

  const content = fs.readFileSync(inputPath, "utf8");

  function toSeconds(t) {
    const [hms, ms] = t.split(",");
    const [h, m, s] = hms.split(":").map(Number);
    return h * 3600 + m * 60 + s + Number(ms) / 1000;
  }

  function toSrt(sec) {
    const totalMs = Math.max(0, Math.round(sec * 1000));
    const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
    const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
    const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
    const ms = String(totalMs % 1000).padStart(3, "0");
    return `${h}:${m}:${s},${ms}`;
  }

  const shifted = content.replace(
    /(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})/g,
    (_, start, end) => {
      const newStart = Math.max(0, toSeconds(start) - shiftSeconds);
      const newEnd = Math.max(newStart + 0.1, toSeconds(end) - shiftSeconds);
      return `${toSrt(newStart)} --> ${toSrt(newEnd)}`;
    }
  );

  fs.writeFileSync(outputPath, shifted, "utf8");
}

function escapeSubtitlePath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/:/g, "\\:");
}

function assertFileExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} íŒŒì¼ì„ ì°¾ì„ ìˆ˜ ì—†ìŠµë‹ˆë‹¤: ${filePath}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    console.log("FFmpeg args:", args.join(" "));
    const ff = spawn(FFMPEG_PATH, args);

    let stderr = "";
    let stdout = "";

    ff.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    ff.stderr.on("data", (data) => {
      const text = data.toString();
      stderr += text;
      process.stdout.write(text);
    });

    ff.on("error", (err) => {
      reject(new Error("FFmpeg ì‹¤í–‰ ì‹¤íŒ¨: " + err.message));
    });

    ff.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`FFmpeg ì¢…ë£Œ ì½”ë“œ ${code}\n${stderr}`));
      }
    });
  });
}

function runFfprobe(args) {
  return new Promise((resolve, reject) => {
    const probe = spawn(FFPROBE_PATH, args);

    let stdout = "";
    let stderr = "";

    probe.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    probe.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    probe.on("error", (err) => {
      reject(new Error("ffprobe ì‹¤í–‰ ì‹¤íŒ¨: " + err.message));
    });

    probe.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`ffprobe ì¢…ë£Œ ì½”ë“œ ${code}\n${stderr}`));
      }
    });
  });
}

async function getMediaDuration(filePath) {
  assertFileExists(filePath, "ê¸¸ì´ í™•ì¸ ëŒ€ìƒ");

  const output = await runFfprobe([
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath
  ]);

  const seconds = Number(output);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`ë¯¸ë””ì–´ ê¸¸ì´ í™•ì¸ ì‹¤íŒ¨: ${filePath}`);
  }
  return seconds;
}

async function padAudioEnd(inputPath, outputPath, seconds = 2.0) {
  assertFileExists(inputPath, "ì›ë³¸ ì˜¤ë””ì˜¤");

  const inputDuration = await getMediaDuration(inputPath);

  await runFfmpeg([
    "-y",
    "-i", inputPath,
    "-af", `apad=pad_dur=${seconds}`,
    "-t", String(inputDuration + seconds),
    "-c:a", "mp3",
    outputPath
  ]);
}

async function generateMessage({ situation, tone }) {
  const toneInstructionMap = {
    warm: "ë”°ëœ»í•˜ê³  ë¶€ë“œëŸ½ê³  ìžì—°ìŠ¤ëŸ½ê²Œ",
    romantic: "ë¡œë§¨í‹±í•˜ê³  ê°ì„±ì ìœ¼ë¡œ, í•˜ì§€ë§Œ ê³¼í•˜ì§€ ì•Šê²Œ",
    sympathy: "ì¡°ì‹¬ìŠ¤ëŸ½ê³  ìœ„ë¡œê°€ ë˜ëŠ” í†¤ìœ¼ë¡œ ì§„ì‹¬ ìžˆê²Œ",
  };

  const toneInstruction =
    toneInstructionMap[(tone || "").toLowerCase()] || toneInstructionMap.warm;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.8,
    messages: [
      {
        role: "system",
        content:
          "You write short spoken message scripts for a digital message card. Keep them natural, concise, emotionally sincere, and easy to read aloud. Write in English only unless explicitly asked otherwise."
      },
      {
        role: "user",
        content: [
          `Situation: ${situation}`,
          `Tone: ${tone || "warm"}`,
          `Instruction: ${toneInstruction}`,
          "Write a short message in natural spoken English.",
          "Keep it around 3 to 6 short sentences.",
          "Avoid stage directions, labels, emoji, and quotes."
        ].join("\n")
      }
    ]
  });

  const text = completion.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("ë©”ì‹œì§€ ìƒì„± ì‹¤íŒ¨");
  return text;
}

async function generateTtsMp3({ message, voiceGender, outputPath }) {
  const ttsVoice = getVoiceByGender(voiceGender);

  const speech = await openai.audio.speech.create({
    model: "gpt-4o-mini-tts",
    voice: ttsVoice,
    input: message,
    format: "mp3"
  });

  const buffer = Buffer.from(await speech.arrayBuffer());
  fs.writeFileSync(outputPath, buffer);
}

function createSrtFromText(text, outputPath, totalSeconds) {
  const parts = splitSentences(text);
  const lines = parts.length ? parts : [String(text).trim()];
  const safeDuration = Math.max(3, Number(totalSeconds) || 8);

  const minSegment = 1.0;
  const totalChars = lines.reduce((sum, line) => sum + Math.max(1, line.length), 0);

  let current = 0;
  const chunks = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const ratio = Math.max(1, line.length) / totalChars;
    let segment = Math.max(minSegment, safeDuration * ratio);

    const remainingLines = lines.length - (i + 1);
    const remainingMin = remainingLines * minSegment;
    const maxAllowed = safeDuration - current - remainingMin;

    if (remainingLines > 0) {
      segment = Math.min(segment, Math.max(minSegment, maxAllowed));
    } else {
      segment = safeDuration - current;
    }

    const start = current;
    const end =
      i === lines.length - 1
        ? safeDuration
        : Math.min(safeDuration, current + segment);

    chunks.push({
      index: i + 1,
      start,
      end,
      text: line
    });

    current = end;
  }

  const srt = chunks
    .map(
      (item) =>
        `${item.index}\n${formatSrtTime(item.start)} --> ${formatSrtTime(item.end)}\n${item.text}\n`
    )
    .join("\n");

  fs.writeFileSync(outputPath, srt, "utf8");
}

function publicUrlForFile(fileName, type = "upload") {
  const route = type === "output" ? "/outputs/" : "/uploads/";
  return `${PUBLIC_BASE_URL}${route}${encodeURIComponent(fileName)}`;
}

async function downloadToFile(url, outputPath) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`ì›ê²© íŒŒì¼ ë‹¤ìš´ë¡œë“œ ì‹¤íŒ¨: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  fs.writeFileSync(outputPath, Buffer.from(arrayBuffer));
}

async function createHeyGenTalkingVideo({ imageUrl, audioUrl, title }) {
  const payload = {
    image_url: imageUrl,
    audio_url: audioUrl,
    title,
    aspect_ratio: "9:16"
  };

  console.log("ðŸ‘‰ HeyGen create payload:", JSON.stringify(payload, null, 2));

  const response = await fetch(`${HEYGEN_BASE_URL}/v2/videos`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "x-api-key": HEYGEN_API_KEY
    },
    body: JSON.stringify(payload)
  });

  const raw = await response.text();

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("HeyGen create ì‘ë‹µì´ JSONì´ ì•„ë‹˜: " + raw.slice(0, 300));
  }

  if (!response.ok) {
    throw new Error("HeyGen create ì‹¤íŒ¨: " + (data?.message || raw));
  }

  const videoId = data?.data?.video_id || data?.video_id;

  if (!videoId) {
    throw new Error("HeyGen video_id ì—†ìŒ");
  }

  return { videoId, raw: data };
}

async function pollHeyGenVideo(videoId) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < HEYGEN_POLL_TIMEOUT_MS) {
    const statusUrl = `${HEYGEN_BASE_URL}/v1/video_status.get?video_id=${encodeURIComponent(videoId)}`;

    const response = await fetch(statusUrl, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        "x-api-key": HEYGEN_API_KEY
      }
    });

    const raw = await response.text();

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("HeyGen status ì‘ë‹µì´ JSONì´ ì•„ë‹˜: " + raw.slice(0, 300));
    }

    if (!response.ok) {
      throw new Error("HeyGen status ì‹¤íŒ¨: " + (data?.message || raw));
    }

    const status = data?.data?.status || data?.status || "unknown";
    const videoUrl =
      data?.data?.video_url ||
      data?.data?.url ||
      data?.video_url ||
      data?.url ||
      null;

    console.log("ðŸ‘‰ HeyGen status:", status);

    if (status === "completed") {
      if (!videoUrl) {
        throw new Error("HeyGen ì™„ë£Œëì§€ë§Œ video_url ì—†ìŒ");
      }
      return { status, videoUrl, raw: data };
    }

    if (status === "failed") {
      throw new Error(
        "HeyGen ë Œë” ì‹¤íŒ¨: " +
        (data?.data?.error?.message || data?.error || data?.message || JSON.stringify(data))
      );
    }

    await sleep(5000);
  }

  throw new Error("HeyGen polling timeout");
}

async function createBackgroundModeVideo({
  backgroundVideoUrl,
  voicePath,
  musicUrl,
  outputPath
}) {
  assertFileExists(voicePath, "ë‚˜ë ˆì´ì…˜");

  const voiceDuration = await getMediaDuration(voicePath);
  const targetDuration = voiceDuration + 2.0;

  console.log("ðŸ”¥ MODE: background");
  console.log("ðŸ”¥ VIDEO URL:", backgroundVideoUrl);
  console.log("ðŸ”¥ MUSIC URL:", musicUrl);

  await runFfmpeg([
    "-y",
    "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
    "-stream_loop", "-1",
    "-i", backgroundVideoUrl,
    "-i", voicePath,
    "-stream_loop", "-1",
    "-i", musicUrl,
    "-filter_complex",
    "[2:a]volume=0.10[music];[1:a]volume=1.0[speech];[speech][music]amix=inputs=2:duration=first:dropout_transition=2[aout]",
    "-map", "0:v:0",
    "-map", "[aout]",
    "-t", String(targetDuration),
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "192k",
    outputPath
  ]);
}

async function createPhotoModeHeyGenVideo({
  imageFileName,
  audioFileName,
  musicUrl,
  subtitlePath,
  outputPath,
  title
}) {
  const imageUrl = publicUrlForFile(imageFileName, "upload");
  const audioUrl = publicUrlForFile(audioFileName, "upload");

  console.log("ðŸ”¥ MODE: photo_heygen");
  console.log("ðŸ”¥ PUBLIC IMAGE URL:", imageUrl);
  console.log("ðŸ”¥ PUBLIC AUDIO URL:", audioUrl);
  console.log("ðŸ”¥ MUSIC URL:", musicUrl);

  const { videoId } = await createHeyGenTalkingVideo({
    imageUrl,
    audioUrl,
    title
  });

  console.log("ðŸ‘‰ HeyGen videoId:", videoId);

  const { videoUrl } = await pollHeyGenVideo(videoId);

  console.log("ðŸ‘‰ HeyGen result URL:", videoUrl);

  const rawTalkingPath = path.join(outputsDir, `heygen_raw_${Date.now()}.mp4`);

  try {
    await downloadToFile(videoUrl, rawTalkingPath);
    assertFileExists(rawTalkingPath, "HeyGen raw video");

    const rawDuration = await getMediaDuration(rawTalkingPath);
    const targetDuration = rawDuration + 1.0;

    await runFfmpeg([
      "-y",
      "-i", rawTalkingPath,
      "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
      "-stream_loop", "-1",
      "-i", musicUrl,
      "-filter_complex",
      "[1:a]volume=0.08[music];[0:a]volume=1.0[speech];[speech][music]amix=inputs=2:duration=first:dropout_transition=2[aout]",
      "-vf", `scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,subtitles=${escapeSubtitlePath(subtitlePath)}`,
      "-map", "0:v:0",
      "-map", "[aout]",
      "-t", String(targetDuration),
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      outputPath
    ]);
  } finally {
    if (fs.existsSync(rawTalkingPath)) {
      try {
        fs.unlinkSync(rawTalkingPath);
      } catch (_) {}
    }
  }
}

async function createSubtitledVideo({
  inputVideoPath,
  subtitlePath,
  outputPath
}) {
  assertFileExists(inputVideoPath, "ìžë§‰ ë„£ì„ ì˜ìƒ");
  assertFileExists(subtitlePath, "ìžë§‰ íŒŒì¼");

  await runFfmpeg([
    "-y",
    "-i", inputVideoPath,
    "-vf", `subtitles=${escapeSubtitlePath(subtitlePath)}`,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-c:a", "copy",
    outputPath
  ]);
}

function cleanupFiles(paths) {
  for (const filePath of paths) {
    if (!filePath) continue;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (err) {
      console.warn("cleanup ì‹¤íŒ¨:", filePath, err.message);
    }
  }
}

async function processCreateVideoJob(jobId, payload) {
  const tempFiles = [];

  try {
    const situation = (payload?.body?.situation || "").trim();
    const email = (payload?.body?.email || "").trim();
    const voice = (payload?.body?.voice || "female").trim().toLowerCase();
    const tone = (payload?.body?.tone || "warm").trim().toLowerCase();
    const file = payload?.file || null;
    const hasPhoto = !!file;
    const mode = getModeLabel(hasPhoto);

    updateJob(jobId, {
      status: "processing",
      step: "validating",
      progress: 5,
      mode,
      voice,
      tone,
      email: email || null
    });

    console.log("ðŸ‘‰ situation:", situation);
    console.log("ðŸ‘‰ email:", email || "(none)");
    console.log("ðŸ‘‰ voice:", voice);
    console.log("ðŸ‘‰ tone:", tone);
    console.log("ðŸ‘‰ mode:", mode);

    if (!situation) {
      throw new Error("situation is required");
    }

    if (!PUBLIC_BASE_URL) {
      throw new Error("PUBLIC_BASE_URL is missing");
    }

    if (hasPhoto && !HEYGEN_API_KEY) {
      throw new Error("HEYGEN_API_KEY is missing");
    }

    const musicUrl = getMusicUrlByTone(tone);
    const backgroundVideoUrl = hasPhoto ? null : getVideoUrlByTone(tone);

    console.log("ðŸ‘‰ selected musicUrl:", musicUrl);
    console.log("ðŸ‘‰ selected videoUrl:", backgroundVideoUrl || "(photo mode)");

    const timestamp = Date.now();
    const uniqueBase = `${jobId}_${timestamp}`;

    const rawTtsFileName = `tts_raw_${uniqueBase}.mp3`;
    const rawTtsPath = path.join(uploadsDir, rawTtsFileName);

    const paddedTtsFileName = `tts_padded_${uniqueBase}.mp3`;
    const paddedTtsPath = path.join(uploadsDir, paddedTtsFileName);

    const subtitlePath = path.join(outputsDir, `sub_${uniqueBase}.srt`);
    const preSubtitlePath = path.join(outputsDir, `pre_${uniqueBase}.mp4`);
    const finalFile = `final_${uniqueBase}.mp4`;
    const finalPath = path.join(outputsDir, finalFile);

    tempFiles.push(rawTtsPath, paddedTtsPath, subtitlePath, preSubtitlePath);
    if (file?.path) tempFiles.push(file.path);

    updateJob(jobId, {
      step: "generating_message",
      progress: 15
    });

    const message = await generateMessage({ situation, tone });
    console.log("ðŸ‘‰ generated message:", message);

    updateJob(jobId, {
      step: "generating_tts",
      progress: 30,
      script: message
    });

    await generateTtsMp3({
      message,
      voiceGender: voice,
      outputPath: rawTtsPath
    });
    console.log("ðŸ‘‰ TTS ìƒì„± ì™„ë£Œ:", rawTtsPath);

    updateJob(jobId, {
      step: "creating_subtitles",
      progress: 45
    });

    const subtitleDuration = await getMediaDuration(rawTtsPath) * 0.97;
    createSrtFromText(message, subtitlePath, subtitleDuration);
    shiftSrtEarlier(subtitlePath, subtitlePath, SUBTITLE_SHIFT_SECONDS);
    console.log("ðŸ‘‰ ìžë§‰ ìƒì„± ì™„ë£Œ:", subtitlePath, "shift:", SUBTITLE_SHIFT_SECONDS, "baseDuration(raw):", subtitleDuration);

    updateJob(jobId, {
      step: "padding_audio",
      progress: 55
    });

    await padAudioEnd(rawTtsPath, paddedTtsPath, 2.0);
    console.log("ðŸ‘‰ ì˜¤ë””ì˜¤ ë íŒ¨ë”© ì™„ë£Œ:", paddedTtsPath);

    if (hasPhoto) {
      updateJob(jobId, {
        step: "creating_photo_video",
        progress: 70
      });

      console.log("ðŸ‘‰ photo mode: HeyGen talking photo + music + subtitles");
      await createPhotoModeHeyGenVideo({
        imageFileName: path.basename(file.path),
        audioFileName: paddedTtsFileName,
        musicUrl,
        subtitlePath,
        outputPath: finalPath,
        title: `Digital Message Card ${uniqueBase}`
      });
    } else {
      updateJob(jobId, {
        step: "creating_background_video",
        progress: 70
      });

      console.log("ðŸ‘‰ background mode: S3 ë°°ê²½ì˜ìƒ + ìŒì„± + ìŒì•… í•©ì„±");
      await createBackgroundModeVideo({
        backgroundVideoUrl,
        voicePath: paddedTtsPath,
        musicUrl,
        outputPath: preSubtitlePath
      });

      updateJob(jobId, {
        step: "burning_subtitles",
        progress: 88
      });

      console.log("ðŸ‘‰ ìžë§‰ ìž…ížˆê¸°");
      await createSubtitledVideo({
        inputVideoPath: preSubtitlePath,
        subtitlePath,
        outputPath: finalPath
      });
    }

    console.log("âœ… ì˜ìƒ ìƒì„± ì™„ë£Œ:", finalPath);

    cleanupFiles(tempFiles);

    const finalVideoUrl = `${PUBLIC_BASE_URL}/outputs/${encodeURIComponent(finalFile)}`;

    updateJob(jobId, {
      status: "completed",
      step: "done",
      progress: 100,
      mode,
      voice,
      tone,
      script: message,
      video_url: `/outputs/${finalFile}`,
      email_sent: false,
      email_error: null,
      error: null
    });

    if (email) {
      try {
        await sendVideoReadyEmail(email, finalVideoUrl);
        console.log("ðŸ“§ ì™„ë£Œ ì´ë©”ì¼ ë°œì†¡:", email);

        updateJob(jobId, {
          email_sent: true,
          email_error: null
        });
      } catch (mailError) {
        console.error("âŒ ì™„ë£Œ ì´ë©”ì¼ ë°œì†¡ ì‹¤íŒ¨:", mailError.message);

        updateJob(jobId, {
          email_sent: false,
          email_error: mailError.message
        });
      }
    }
  } catch (error) {
    console.error(`âŒ create-video job error [${jobId}]:`, error);
    cleanupFiles(tempFiles);

    const failedEmail = (payload?.body?.email || "").trim();

    updateJob(jobId, {
      ok: false,
      status: "error",
      step: "failed",
      email_sent: false,
      error: error?.message || "server error"
    });

    if (failedEmail) {
      try {
        await sendVideoFailedEmail(failedEmail);
        console.log("ðŸ“§ ì‹¤íŒ¨ ì´ë©”ì¼ ë°œì†¡:", failedEmail);
      } catch (mailError) {
        console.error("âŒ ì‹¤íŒ¨ ì´ë©”ì¼ ë°œì†¡ ì‹¤íŒ¨:", mailError.message);
      }
    }
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, message: "server alive" });
});

app.get("/video-status/:jobId", (req, res) => {
  const job = jobs[req.params.jobId];

  if (!job) {
    return res.status(404).json({
      ok: false,
      error: "Job not found"
    });
  }

  return res.json(job);
});

app.get("/", (_req, res) => {
  res.send(`
    <!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Digital Message Card Test</title>
      <style>
        body { font-family: Arial, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 16px; }
        textarea, input, button, select { width: 100%; padding: 12px; margin-top: 10px; box-sizing: border-box; }
        button { cursor: pointer; }
        .card { border: 1px solid #ddd; border-radius: 12px; padding: 16px; margin-top: 20px; }
        video { width: 100%; margin-top: 12px; border-radius: 12px; background: #000; }
        .muted { color: #666; font-size: 14px; }
        pre { white-space: pre-wrap; }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      </style>
    </head>
    <body>
      <h1>Digital Message Card Test</h1>
      <p class="muted">Photo mode uses HeyGen talking photo. Background mode uses S3 video + music.</p>

      <form id="form">
        <label>Situation</label>
        <textarea name="situation" rows="5" placeholder="I want to apologize softly after an argument and sound sincere." required></textarea>

        <div class="grid">
          <div>
            <label>Voice</label>
            <select name="voice">
              <option value="female" selected>Female</option>
              <option value="male">Male</option>
            </select>
          </div>

          <div>
            <label>Tone</label>
            <select name="tone">
              <option value="warm" selected>Warm</option>
              <option value="romantic">Romantic</option>
              <option value="sympathy">Sympathy</option>
            </select>
          </div>
        </div>

        <label>Email</label>
        <input type="email" name="email" placeholder="test@test.com" />

        <label>Photo (optional)</label>
        <input type="file" name="photo" accept="image/*" />

        <button type="submit">Create Video</button>
      </form>

      <div class="card">
        <strong>Status</strong>
        <pre id="status">Waiting...</pre>
      </div>

      <div class="card">
        <strong>Mode / Voice / Tone</strong>
        <pre id="meta">-</pre>
      </div>

      <div class="card">
        <strong>Generated Message</strong>
        <pre id="message">None yet</pre>
      </div>

      <div class="card">
        <strong>Progress</strong>
        <pre id="progress">-</pre>
      </div>

      <div class="card">
        <strong>Result Video</strong>
        <video id="video" controls></video>
      </div>

      <script>
        const form = document.getElementById("form");
        const statusEl = document.getElementById("status");
        const metaEl = document.getElementById("meta");
        const messageEl = document.getElementById("message");
        const progressEl = document.getElementById("progress");
        const videoEl = document.getElementById("video");

        let pollTimer = null;

        function stopPolling() {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        }

        async function fetchJobStatus(jobId) {
          const res = await fetch("/video-status/" + encodeURIComponent(jobId));
          const data = await res.json();

          if (!res.ok) {
            throw new Error(data.error || "Failed to fetch job status");
          }

          return data;
        }

        function renderJob(data) {
          statusEl.textContent = data.status || "-";
          metaEl.textContent =
            "Mode: " + (data.mode || "-") + "\\n" +
            "Voice: " + (data.voice || "-") + "\\n" +
            "Tone: " + (data.tone || "-");
          messageEl.textContent = data.script || "(Generating...)";
          progressEl.textContent =
            "Step: " + (data.step || "-") + "\\n" +
            "Progress: " + (data.progress ?? "-") + "%";

          if (data.video_url) {
            if (videoEl.src !== location.origin + data.video_url) {
              videoEl.src = data.video_url;
              videoEl.load();
            }
          }
        }

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          stopPolling();

          statusEl.textContent = "Queued...";
          metaEl.textContent = "-";
          messageEl.textContent = "Generating...";
          progressEl.textContent = "Step: queued\\nProgress: 0%";
          videoEl.removeAttribute("src");
          videoEl.load();

          try {
            const formData = new FormData(form);

            const res = await fetch("/create-video", {
              method: "POST",
              body: formData
            });

            const data = await res.json();

            if (!res.ok || !data.ok) {
              throw new Error(data.error || "Video generation failed");
            }

            const jobId = data.jobId;
            statusEl.textContent = "Queued: " + jobId;

            pollTimer = setInterval(async () => {
              try {
                const job = await fetchJobStatus(jobId);
                renderJob(job);

                if (job.status === "completed") {
                  stopPolling();
                  statusEl.textContent = "Done";
                } else if (job.status === "error") {
                  stopPolling();
                  statusEl.textContent = "Error: " + (job.error || "Unknown error");
                }
              } catch (err) {
                stopPolling();
                statusEl.textContent = "Error: " + err.message;
              }
            }, 3000);

            const firstJob = await fetchJobStatus(jobId);
            renderJob(firstJob);
          } catch (err) {
            stopPolling();
            statusEl.textContent = "Error: " + err.message;
            metaEl.textContent = "-";
            messageEl.textContent = "Failed";
            progressEl.textContent = "-";
          }
        });
      </script>
    </body>
    </html>
  `);
});

app.post("/create-video", upload.single("photo"), async (req, res) => {
  try {
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const situation = (req.body.situation || "").trim();
    const email = (req.body.email || "").trim();
    const voice = (req.body.voice || "female").trim().toLowerCase();
    const tone = (req.body.tone || "warm").trim().toLowerCase();
    const hasPhoto = !!req.file;
    const mode = getModeLabel(hasPhoto);

    if (!situation) {
      if (req.file?.path) cleanupFiles([req.file.path]);
      return res.status(400).json({ ok: false, error: "situation is required" });
    }

    createJob(jobId, {
      status: "queued",
      step: "queued",
      progress: 0,
      mode,
      voice,
      tone,
      email: email || null
    });

    res.json({
      ok: true,
      jobId,
      status: "queued",
      mode,
      voice,
      tone
    });

    setImmediate(() => {
      processCreateVideoJob(jobId, {
        body: req.body,
        file: req.file
      }).catch((error) => {
        console.error(`âŒ fatal background job error [${jobId}]:`, error);
        updateJob(jobId, {
          ok: false,
          status: "error",
          step: "failed",
          error: error?.message || "server error"
        });
      });
    });
  } catch (error) {
    console.error("âŒ create-video enqueue error:", error);
    if (req.file?.path) cleanupFiles([req.file.path]);

    return res.status(500).json({
      ok: false,
      error: error?.message || "server error"
    });
  }
});

setInterval(() => {
  const now = Date.now();
  const maxAgeMs = 1000 * 60 * 60 * 6;

  for (const [jobId, job] of Object.entries(jobs)) {
    const created = new Date(job.createdAt).getTime();
    if (Number.isFinite(created) && now - created > maxAgeMs) {
      delete jobs[jobId];
    }
  }
}, 1000 * 60 * 30);

const server = app.listen(port, () => {
  console.log(`ðŸ”¥ Server running on port ${port}`);
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 121000;
