const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const upload = multer({ dest: "uploads/" });

// ✅ ffmpeg 경로 (중요)
const FFMPEG_PATH = "C:\\ffmpeg\\bin\\ffmpeg.exe";

// 기본 파일 경로
const BG = "assets/backgrounds/default.mp4";
const MUSIC = "assets/music/default.mp3";

// 테스트용 메시지 생성 함수 (나중에 GPT 연결 가능)
function generateMessage(situation) {
  return "우리 좀 어색해진 것 같은데, 괜찮아? 다시 웃으면서 이야기해보자. 너무 걱정하지 마.";
}

// 👉 SRT 자막 생성
function createSRT(text, filepath, duration = 7) {
  const srt = `1
00:00:00,000 --> 00:00:0${duration},000
${text}
`;
  fs.writeFileSync(filepath, srt, "utf8");
}

app.post("/create-video", upload.single("photo"), async (req, res) => {
  try {
    const situation = req.body.situation;
    if (!situation) {
      return res.json({ ok: false, error: "상황 설명이 필요합니다." });
    }

    console.log("👉 상황:", situation);

    const message = generateMessage(situation);
    console.log("👉 생성 메시지:", message);

    const outputVideo = `outputs/output_${Date.now()}.mp4`;
    const subtitleFile = `outputs/sub_${Date.now()}.srt`;

    // 자막 생성
    createSRT(message, subtitleFile, 7);

    // ffmpeg 실행 (자막 포함)
    const args = [
      "-y",
      "-i", BG,
      "-i", MUSIC,
      "-vf", `subtitles=${subtitleFile.replace(/\\/g, "/")}`,
      "-shortest",
      "-c:v", "libx264",
      "-c:a", "aac",
      outputVideo
    ];

    const ff = spawn(FFMPEG_PATH, args, { windowsHide: true });

    ff.stderr.on("data", (data) => {
      console.log(data.toString());
    });

    ff.on("close", (code) => {
      if (code !== 0) {
        return res.json({ ok: false, error: "FFmpeg 실행 실패" });
      }

      res.json({
        ok: true,
        message,
        video_url: outputVideo
      });
    });

  } catch (err) {
    console.error(err);
    res.json({ ok: false, error: err.message });
  }
});

app.use(express.static(__dirname));

const port = 3000;
app.listen(port, () => {
  console.log(`🔥 Server running on port ${port}`);
});
