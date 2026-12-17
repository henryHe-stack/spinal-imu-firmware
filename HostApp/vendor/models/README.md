# 摄像头姿态模型

- 模型：MediaPipe Pose Landmarker Lite，float16，版本 1。
- 来源：https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task
- SHA-256：`59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a`
- 配套运行时：`../tasks-vision/`，MediaPipe Tasks Vision 0.10.14，Apache-2.0，许可证随附。
- 运行时沿用用户提供的手势识别示例；手势模型没有用于本项目。
- 视频、关键点和推理均在本机处理；加载本地 JS、WASM 和模型，无 CDN 回退。

模型说明：https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker
