const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const OpenAI = require("openai");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const uploadsDir = path.join(__dirname, "uploads");
const outputsDir = path.join(__dirname, "outputs");
const assetsDir = path.join(__dirname, "assets");
const musicDir = path.join(assetsDir, "music");
const videoDir = path.join(assetsDir, "video");

for (const dir of [uploadsDir, outputsDir, assetsDir, musicDir, videoDir]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const upload = multer({ dest: uploadsDir });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/outputs", express.static(outputsDir));
app.use("/uploads", express.static(uploadsDir));

function escapeSubtitlePath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/:/g, "\\:");
}

function assertFileExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} 파일을 찾을 수 없습니다: ${filePath}`);
  }
}

function getMusicByTone(tone) {
  switch ((tone || "").toLowerCase()) {
    case "warm":
      return path.join(musicDir, "warm.mp3");
    case "romantic":
      return path.join(musicDir, "romantic.mp3");
    case "sympathy":
      return path.join(musicDir, "sympathy.mp3");
    default:
      return path.join(musicDir, "warm.mp3");
  }
}

function getBackgroundVideoByTone(tone) {
  switch ((tone || "").toLowerCase()) {
    case "warm":
      return path.join(videoDir, "warm.mp4");
    case "romantic":
      return path.join(videoDir, "romantic.mp4");
    case "sympathy":
      return path.join(videoDir, "sympathy.mp4");
    default:
      return path.join(videoDir, "warm.mp4");
  }
}

function getVoiceByGender(gender) {
  switch ((gender || "").toLowerCase()) {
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
    .split(/(?<=[.!?。！？]|다\.|요\.|죠\.|네\.|까\.)\s+/)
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

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    console.log("FFmpeg args:", args.join(" "));
    console.log("🔥 VERSION CHECK V3");

console.log("🎵 MUSIC PATH:", musicPath);
console.log("🎬 VIDEO PATH:", videoPath);
console.log("🖼️ PHOTO MODE:", !!photo);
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
      reject(new Error("FFmpeg 실행 실패: " + err.message));
    });

    ff.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`FFmpeg 종료 코드 ${code}\n${stderr}`));
      }
    });
  });
}

function runFfprobe(args) {
  return new Promise((resolve, reject) => {
    const ffprobePath = process.env.FFPROBE_PATH || "ffprobe";
    const probe = spawn(ffprobePath, args);

    let stdout = "";
    let stderr = "";

    probe.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    probe.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    probe.on("error", (err) => {
      reject(new Error("ffprobe 실행 실패: " + err.message));
    });

    probe.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`ffprobe 종료 코드 ${code}\n${stderr}`));
      }
    });
  });
}

async function getMediaDuration(filePath) {
  assertFileExists(filePath, "길이 확인 대상");

  const output = await runFfprobe([
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath
  ]);

  const seconds = Number(output);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`미디어 길이 확인 실패: ${filePath}`);
  }
  return seconds;
}

async function padAudioEnd(inputPath, outputPath, seconds = 2.0) {
  assertFileExists(inputPath, "원본 오디오");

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
    warm: "따뜻하고 부드럽고 자연스럽게",
    romantic: "로맨틱하고 감성적으로, 하지만 과하지 않게",
    sympathy: "조심스럽고 위로가 되는 톤으로 진심 있게",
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
  if (!text) throw new Error("메시지 생성 실패");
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

  const minSegment = 1.2;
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

async function createBackgroundModeVideo({
  backgroundVideoPath,
  voicePath,
  musicPath,
  outputPath
}) {
  assertFileExists(backgroundVideoPath, "배경 영상");
  assertFileExists(voicePath, "나레이션");
  assertFileExists(musicPath, "배경 음악");

  const voiceDuration = await getMediaDuration(voicePath);
  const targetDuration = voiceDuration + 2.0;

  await runFfmpeg([
    "-y",
    "-stream_loop", "-1",
    "-i", backgroundVideoPath,
    "-i", voicePath,
    "-stream_loop", "-1",
    "-i", musicPath,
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

async function createSubtitledVideo({
  inputVideoPath,
  subtitlePath,
  outputPath
}) {
  assertFileExists(inputVideoPath, "자막 넣을 영상");
  assertFileExists(subtitlePath, "자막 파일");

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

async function createPhotoModeFallbackVideo({
  imagePath,
  voicePath,
  musicPath,
  outputPath
}) {
  assertFileExists(imagePath, "업로드 이미지");
  assertFileExists(voicePath, "나레이션");
  assertFileExists(musicPath, "배경 음악");

  const voiceDuration = await getMediaDuration(voicePath);
  const targetDuration = voiceDuration + 2.0;

  await runFfmpeg([
    "-y",
    "-loop", "1",
    "-i", imagePath,
    "-i", voicePath,
    "-stream_loop", "-1",
    "-i", musicPath,
    "-filter_complex",
    "[2:a]volume=0.08[music];[1:a]volume=1.0[speech];[speech][music]amix=inputs=2:duration=first:dropout_transition=2[aout]",
    "-map", "0:v:0",
    "-map", "[aout]",
    "-t", String(targetDuration),
    "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-tune", "stillimage",
    "-c:a", "aac",
    "-b:a", "192k",
    outputPath
  ]);
}

function cleanupFiles(paths) {
  for (const filePath of paths) {
    if (!filePath) continue;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (err) {
      console.warn("cleanup 실패:", filePath, err.message);
    }
  }
}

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
      <p class="muted">You can test with or without a photo.</p>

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
        <strong>Result Video</strong>
        <video id="video" controls></video>
      </div>

      <script>
        const form = document.getElementById("form");
        const statusEl = document.getElementById("status");
        const metaEl = document.getElementById("meta");
        const messageEl = document.getElementById("message");
        const videoEl = document.getElementById("video");

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          statusEl.textContent = "Generating...";
          metaEl.textContent = "-";
          messageEl.textContent = "Generating...";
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

            statusEl.textContent = "Done";
            metaEl.textContent =
              "Mode: " + data.mode + "\\nVoice: " + data.voice + "\\nTone: " + data.tone;
            messageEl.textContent = data.script || "(No message)";

            if (data.video_url) {
              videoEl.src = data.video_url;
              videoEl.load();
            }
          } catch (err) {
            statusEl.textContent = "Error: " + err.message;
            metaEl.textContent = "-";
            messageEl.textContent = "Failed";
          }
        });
      </script>
    </body>
    </html>
  `);
});

app.post("/create-video", upload.single("photo"), async (req, res) => {
  const tempFiles = [];

  try {
    const situation = (req.body.situation || "").trim();
    const email = (req.body.email || "").trim();
    const voice = (req.body.voice || "female").trim().toLowerCase();
    const tone = (req.body.tone || "warm").trim().toLowerCase();
    const hasPhoto = !!req.file;
    const mode = getModeLabel(hasPhoto);

    console.log("👉 situation:", situation);
    console.log("👉 email:", email || "(none)");
    console.log("👉 voice:", voice);
    console.log("👉 tone:", tone);
    console.log("👉 mode:", mode);

    if (!situation) {
      return res.status(400).json({ ok: false, error: "situation is required" });
    }

    const musicPath = getMusicByTone(tone);
    assertFileExists(musicPath, "배경 음악");
    console.log("👉 musicPath:", musicPath);

    let backgroundVideoPath = null;
    if (!hasPhoto) {
      backgroundVideoPath = getBackgroundVideoByTone(tone);
      assertFileExists(backgroundVideoPath, "배경 영상");
      console.log("👉 backgroundVideoPath:", backgroundVideoPath);
    }

    const timestamp = Date.now();

    const rawTtsPath = path.join(uploadsDir, `tts_raw_${timestamp}.mp3`);
    const paddedTtsPath = path.join(uploadsDir, `tts_padded_${timestamp}.mp3`);
    const subtitlePath = path.join(outputsDir, `sub_${timestamp}.srt`);
    const preSubtitlePath = path.join(outputsDir, `pre_${timestamp}.mp4`);
    const finalFile = `final_${timestamp}.mp4`;
    const finalPath = path.join(outputsDir, finalFile);

    tempFiles.push(rawTtsPath, paddedTtsPath, subtitlePath, preSubtitlePath);
    if (req.file?.path) tempFiles.push(req.file.path);

    const message = await generateMessage({ situation, tone });
    console.log("👉 generated message:", message);

    console.log("👉 TTS 생성 시작");
    await generateTtsMp3({
      message,
      voiceGender: voice,
      outputPath: rawTtsPath
    });
    console.log("👉 TTS 생성 완료:", rawTtsPath);

    console.log("👉 오디오 끝 패딩 시작");
    await padAudioEnd(rawTtsPath, paddedTtsPath, 2.0);
    console.log("👉 오디오 끝 패딩 완료:", paddedTtsPath);

    const audioDuration = await getMediaDuration(paddedTtsPath);
    const adjustedDuration = audioDuration + 2.0;

    createSrtFromText(message, subtitlePath, adjustedDuration);
    console.log("👉 자막 생성 완료:", subtitlePath);

    if (hasPhoto) {
      console.log("👉 photo mode: 업로드 사진 + 음성 + 음악 합성");
      await createPhotoModeFallbackVideo({
        imagePath: req.file.path,
        voicePath: paddedTtsPath,
        musicPath,
        outputPath: preSubtitlePath
      });
    } else {
      console.log("👉 background mode: 배경영상 + 음성 + 음악 합성");
      await createBackgroundModeVideo({
        backgroundVideoPath,
        voicePath: paddedTtsPath,
        musicPath,
        outputPath: preSubtitlePath
      });
    }

    console.log("👉 자막 입히기");
    await createSubtitledVideo({
      inputVideoPath: preSubtitlePath,
      subtitlePath,
      outputPath: finalPath
    });

    console.log("✅ 영상 생성 완료:", finalPath);

    cleanupFiles(tempFiles);

    return res.json({
      ok: true,
      mode,
      voice,
      tone,
      script: message,
      video_url: `/outputs/${finalFile}`
    });
  } catch (error) {
    console.error("❌ create-video error:", error);
    cleanupFiles(tempFiles);

    return res.status(500).json({
      ok: false,
      error: error?.message || "server error"
    });
  }
});

app.listen(port, () => {
  console.log(`🔥 Server running on port ${port}`);
});
