# Changelog

本项目采用四段版本号 `MAJOR.MINOR.PATCH.MICRO`。所有重要变更记录在此文件中。

## [Unreleased]

### Added

- HostApp：新增 `js/time-align.js`，按节点缓冲三路 IMU，并提供 `nearest` 与
  `affine + SLERP` 两种相机时间对齐策略；配套 Node 单元测试覆盖时钟拟合、
  三节点顺序读取偏移、陈旧帧和无效样本。
- 文档：新增 `Docs/TIME_ALIGNMENT.md`，说明时间戳语义、API 契约和当前限制。

### Validation boundary

- 仅主机 Node 单元测试与静态审查；未接入真实相机，未做硬件 FSYNC 验证。

## [0.1.0.3] - 2026-11-28

- STM32 默认使用 TCA9548A 三节点拓扑和 BNO055 内部振荡器；至少有一个有效节点时发送采样帧，仍保留 C0/C4/C7 固定槽位。增加单颗直连台架配置及独立 UART、I2C 诊断构建。
- 上位机修复串口从二进制半帧接入时误锁文本模式的问题，保留 NDJSON、CSV 与 A5 5A 命令应答兼容性。
- 浏览器增加 S06 分段角的工程预览，保留单节点姿态显示；新版 Windows 工作站源码复用网页界面，区分 A5 5A 串口预览与 D0 正式测量。
- 线上协议仍为 A5 5A v1，设备 GET_INFO 保持原版本字节。此里程碑以编译、主机测试和模拟串口验证为准，不代表实机整套验收。

## [0.1.0.2] - 2026-11-25

- 固件 CTest 可脱离上位机目录运行；完整仓库验证两端的协议固定向量一致。
- 补充 STM32、HostApp 与 D0 工作站的使用边界，以及 HC-05 到 Windows 的联调步骤。
- 此版本仅更新测试与文档；固件的设备版本号和线上协议未改变。

## [0.1.0.1] - 2026-11-17

### Added

- 按 11.17 原理图新增 PC USART1（PA9/PA10）并保留 HC-05 USART2，双路独立 RX circular DMA、软件环形缓冲和 TX DMA。
- 完成 BNO055 分步启动、软复位、NDOF、外部晶振选择、轴映射、51 字节采样读取、质量标记和失败重试。
- 完成 TIM2 1 MHz 16 位溢出扩展、固定周期采集、I2C 释放与复用器恢复。
- 定义 v1 二进制数据/命令/应答协议与 CRC16/CCITT-FALSE，新增源串口应答和启动/停止/周期/重初始化/版本/状态命令。
- 新增三节点 22 字节校准参数保存/恢复；Flash 末尾 2 KB 为双槽校准存储，应用区缩为 62 KB。
- 新增任务心跳、栈水位、UART 错误计数、PA4 蓝牙状态、PC13 指示灯与默认关闭的 IWDG 策略。
- 上位机兼容二进制与旧文本，处理无效节点、时间戳回绕、曲线单位和命令应答。
- 新增实际 C 驱动的 mock HAL 测试及跨语言协议固定向量，补充串口分帧和浏览器回归。

### Validation boundary

- 验证范围为 ARM 编译、主机 mock HAL 和模拟 Web Serial；未烧录实物验证。
- MCU 颈部运动算法与中立位命令仍为占位；NDOF 磁干扰、真实时序、校准掉电与无线吞吐仍待台架验证。
- `.ioc` 与外设代码已同步修改，尚未用 CubeMX GUI 重新生成并比对。再生成必须保留 62 KB 链接边界和业务接入。

## [0.1.0.0] - 2026-10-21

### Added

- 建立 STM32F103C8T6、HAL、FreeRTOS 和 CMake 固件基线。
- 建立 App、BSP、Devices、Services、Tasks、Common 和 Config 分层。
- 新增 Acquisition、Communication、Command 和 Health 四个静态任务。
- 新增静态采集队列、命令队列和三节点 IMU 内部数据模型。
- 新增 TCA9548A 基础驱动和 BNO055 探测接口。
- 新增诊断计数器、协议接口与颈部相对姿态算法占位模块。
- 新增架构、协作、路线图和 GitHub 工作流文档。

### Known limitations

- BNO055 完整配置和采样读取尚未实现。
- USART2 circular DMA 接收与版本化线上协议尚未实现。
- TIM2 微秒时间戳、TIM3 50 Hz 节拍和硬件同步尚未验证。
- 尚未完成开发板、柔性板或佩戴实验验证。
