using System;
using System.Drawing;
using System.IO;
using System.IO.Ports;
using System.Linq;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using NeckF103;

internal sealed class DesktopHost : Form
{
    private const string Origin = "https://spinal-imu.invalid/";
    private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
    private readonly Timer serialTimer = new Timer { Interval = 20 };
    private readonly byte[] serialBuffer = new byte[16384];
    private SerialPort serial;
    private string connection;
    private bool choosing;
    private bool saving;
    private readonly DataEngine engine;
    private readonly MeasurementDisplay display=new MeasurementDisplay();
    private bool pageReady;
    private readonly CameraZeroMonitor cameraZero = new CameraZeroMonitor();
    private string cameraZeroId;
    private string lastPostureStatus;
    private string lastToolsStatus;
    private bool cameraCancel;

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new DesktopHost());
    }

    private DesktopHost()
    {
        Text = "颈部姿态三维工作站";
        ClientSize = new Size(1360, 880);
        MinimumSize = new Size(820, 580);
        StartPosition = FormStartPosition.CenterScreen;
        WindowState = FormWindowState.Maximized;
        string build=AppDomain.CurrentDomain.BaseDirectory;
        engine=new DataEngine(MeasurementFiles.Root(build),build);
        engine.BeforeStart=delegate {
            if(serial!=null) throw new InvalidOperationException("请在三维页断开预览串口，再启动正式测量。");
        };
        engine.Pipe.DisplayBytes=delegate(byte[] data,int count) {
            display.Append(engine.Kind,data,count);
        };
        engine.Pipe.DisplayRelative=display.AppendAngles;
        engine.Pipe.Alerts.Notify=display.AppendAlert;
        Controls.Add(view);
        Shown += Initialize;
        serialTimer.Interval=40;
        serialTimer.Tick += delegate {
            ReadAvailable(null,EventArgs.Empty); PollCameraZero();
            if(pageReady) {
                bool boundary=display.Flush(engine,Send);
                if(engine.Active && engine.Kind=="SERIAL") {
                    var status=engine.Pipe.AlertState(engine.Now);
                    string message="posture-status|"+status.Level+"|"+status.Text;
                    if(boundary || message!=lastPostureStatus) Send(message);
                    lastPostureStatus=message;
                } else lastPostureStatus=null;
                UpdateTools();
            }
        };
        serialTimer.Start();
        FormClosing += delegate(object sender,FormClosingEventArgs e) {
            try { ClosePort(); engine.Dispose(); }
            catch(Exception ex) { e.Cancel=true; MessageBox.Show(this,ex.Message,Text); }
        };
        FormClosed += delegate { serialTimer.Dispose(); };
    }

    private async void Initialize(object sender, EventArgs args)
    {
        try {
            string ui = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ui");
            if (!File.Exists(Path.Combine(ui, "index.html"))) throw new FileNotFoundException("缺少 ui 文件夹，请将程序与配套文件放在一起。");
            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SpinalImuDesktop", "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            await view.EnsureCoreWebView2Async(environment);
            var web = view.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping("spinal-imu.invalid", ui, CoreWebView2HostResourceAccessKind.DenyCors);
            web.Settings.IsStatusBarEnabled = false;
            web.Settings.AreHostObjectsAllowed = false;
            web.NavigationStarting += (s, e) => { e.Cancel = !IsAppPage(e.Uri); };
            web.NewWindowRequested += (s, e) => { e.Handled = true; };
            web.WebMessageReceived += Receive;
            // Only our local UI may ask for the camera. WebView still presents its
            // normal permission prompt; no microphone or remote origin is allowed.
            web.PermissionRequested += (s, e) => {
                Uri permissionOrigin;
                if (!Uri.TryCreate(e.Uri,UriKind.Absolute,out permissionOrigin) ||
                    permissionOrigin.GetLeftPart(UriPartial.Authority)+"/" != Origin ||
                    e.PermissionKind != CoreWebView2PermissionKind.Camera)
                    e.State = CoreWebView2PermissionState.Deny;
            };
            web.Navigate(Origin + "index.html");
        } catch (Exception ex) {
            if (!IsDisposed) MessageBox.Show(this, "工作站界面加载失败，请检查 WebView2 与 ui 文件夹。\n" + ex.Message, Text);
        }
    }

    private static bool IsAppPage(string address)
    {
        Uri uri;
        return Uri.TryCreate(address, UriKind.Absolute, out uri)
            && uri.GetLeftPart(UriPartial.Path) == Origin + "index.html";
    }

    private void Receive(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!IsAppPage(e.Source)) return;
        string message;
        try { message = e.TryGetWebMessageAsString(); } catch (ArgumentException) { return; }
        if (String.IsNullOrEmpty(message)) return;
        if (message=="measurement-ready") { pageReady=true; lastToolsStatus=null; display.Refresh(); return; }
        if (message.StartsWith("drive-note|",StringComparison.Ordinal)) {
            string[] note=message.Split('|');
            ulong frame;
            if(note.Length!=3 || !ulong.TryParse(note[2],out frame) || !engine.Active || engine.Kind!="SERIAL") return;
            string label;
            switch(note[1]) {
                case "drive-left": label="持续左转头"; break;
                case "drive-right": label="持续右转头"; break;
                case "drive-down": label="持续低头"; break;
                case "drive-combined": label="持续低头并转头"; break;
                case "drive-tilt-left": label="持续左侧屈"; break;
                case "drive-tilt-right": label="持续右侧屈"; break;
                case "drive-repeat": label="反复低头"; break;
                case "drive-dip": label="反复垂头（建议安全停车休息）"; break;
                case "health-forward": label="长时间前屈"; break;
                case "health-back": label="长时间后仰"; break;
                case "health-left": label="长时间左转头"; break;
                case "health-right": label="长时间右转头"; break;
                case "health-tilt-left": label="长时间左侧屈"; break;
                case "health-tilt-right": label="长时间右侧屈"; break;
                case "drive-nod": label="连续点头（建议安全停车休息）"; break;
                default: return;
            }
            lock(engine.Pipe.Sync) {
                var relative=engine.Pipe.View.Relative;
                if(engine.Pipe.Recorder!=null && relative!=null && frame<=relative.Relative.Frame &&
                    relative.Relative.Frame-frame<=1000000 && relative.Relative.Reference!=0)
                    engine.Pipe.Note("驾驶动作试用提醒："+label+"，采集时间 "+frame+" μs",engine.Now);
            }
            return;
        }
        if (message=="measurement-stop" || message=="measurement-config" || message=="measurement-control" ||
            message=="measurement-zero" || message=="measurement-record" || message=="measurement-replay" ||
            message=="measurement-pause" || message=="measurement-resume") {
            BeginInvoke((Action)delegate { ExecuteMeasurementAction(message); });
            return;
        }
        if (message.StartsWith("camera-zero|",StringComparison.Ordinal)) {
            string request=message.Substring("camera-zero|".Length);
            uint requestNumber;
            if(!uint.TryParse(request,out requestNumber)) return;
            try {
                if(cameraZeroId!=null || cameraCancel || !engine.Active || engine.Kind!="SERIAL")
                    throw new InvalidOperationException("请连接正式测量串口并等待前次归零结束");
                lock(engine.Pipe.Sync) {
                    var snapshot=engine.Pipe.Snapshot(engine.Now);
                    cameraZero.Begin(snapshot,engine.Now);
                    engine.DeviceCommand(2);
                }
                cameraZeroId=request;
                engine.Pipe.Note("CAMERA_NEUTRAL：侧坐位置与三节点稳定通过，已请求正式测量归零",engine.Now);
            } catch(Exception ex) { Send("camera-zero-result|"+request+"|error|"+ex.Message); }
            return;
        }
        if (message=="camera-zero-cancel|"+cameraZeroId && cameraZeroId!=null) {
            cameraZeroId=null; cameraCancel=true; return;
        }
        if (message.StartsWith("csv\nreceived_at,sequence,node,",StringComparison.Ordinal)) {
            if (!saving) {
                saving=true;
                BeginInvoke((Action)delegate { SaveCsv(message.Substring(4)); });
            }
            return;
        }
        string[] parts = message.Split('|');
        uint id;
        if (parts.Length < 2 || !uint.TryParse(parts[1], out id)) return;
        if (parts[0] == "close" && parts[1] == connection) {
            ClosePort(); Send("closed|" + parts[1]); return;
        }
        int baud;
        if (parts.Length != 3 || parts[0] != "open" || !int.TryParse(parts[2], out baud)
            || !new[] {115200,230400,460800,921600}.Contains(baud)) return;
        if (serial != null || choosing || engine.Active) { Send("error|" + parts[1] + "|请先停止当前数据源"); return; }
        choosing = true;
        BeginInvoke((Action)delegate { OpenPort(parts[1], baud); });
    }

    private void UpdateTools()
    {
        bool live=engine.Active && engine.Kind=="SERIAL", replay=engine.Active && engine.Kind=="REPLAY";
        string state,record;
        bool canRecord,recording;
        lock(engine.Pipe.Sync) {
            canRecord=live && engine.Pipe.View.Session!=null;
            var capture=engine.Pipe.Recorder ?? engine.Pipe.LastRecorder;
            recording=engine.Pipe.Recorder!=null;
            record=capture==null?"":capture.DirectoryPath+" · "+(capture.Error.Length!=0?"写入失败":capture.Completed?"已保存":recording?"正在记录":"正在保存");
            state=live?engine.State+" · "+engine.Device.Status:replay?engine.State:"";
            var rel=live?engine.Pipe.View.Relative:null;
            if(rel!=null && rel.Relative.Reference!=0 && (rel.Relative.Pairs[0].Mask&2)!=0) state+=" · 整体零位 "+rel.Relative.Reference;
        }
        string status="measurement-tools|"+engine.Active+"|"+live+"|"+replay+"|"+canRecord+"|"+recording+"|"+record+"|"+state;
        if(status!=lastToolsStatus) { Send(status); lastToolsStatus=status; }
    }

    private void ExecuteMeasurementAction(string command)
    {
        try {
            switch(command) {
                case "measurement-stop": engine.Stop(); break;
                case "measurement-config": MeasurementProfile.Edit(engine,this); break;
                case "measurement-control": using(var dialog=new DeviceControlForm(engine)) dialog.ShowDialog(this); break;
                case "measurement-zero": engine.DeviceCommand(2); break;
                case "measurement-record":
                    if(engine.Pipe.Recorder!=null) engine.Pipe.StopCapture();
                    else {
                        if(!engine.Active || engine.Kind!="SERIAL") throw new InvalidOperationException("请先连接样机并等待 D0 会话登记");
                        engine.Pipe.StartCapture(engine.TaskRoot,engine.Now);
                    }
                    break;
                case "measurement-replay":
                    if(serial!=null || engine.Active || choosing) throw new InvalidOperationException("请先停止当前串口或回放");
                    choosing=true;
                    try {
                        using(var dialog=new OpenFileDialog {Title="选择回放 BIN",Filter="D0 记录 (*.bin)|*.bin",InitialDirectory=Path.Combine(engine.TaskRoot,"data","示例数据")}) {
                            if(dialog.ShowDialog(this)==DialogResult.OK) engine.StartReplay(dialog.FileName);
                        }
                    } finally { choosing=false; }
                    break;
                case "measurement-pause": engine.PauseReplay(true); break;
                case "measurement-resume": engine.PauseReplay(false); break;
            }
        } catch(Exception ex) { Send("measurement-error|"+ex.Message); }
    }

    private void PollCameraZero()
    {
        if(cameraZeroId==null && !cameraCancel) return;
        lock(engine.Pipe.Sync) {
            var snapshot=engine.Pipe.Snapshot(engine.Now);
            if(cameraCancel) {
                if(!engine.Active || engine.Kind!="SERIAL" || !cameraZero.SameSession(snapshot)) cameraCancel=false;
                else if(engine.Device.Ready(engine.Now)) {
                    try { engine.DeviceCommand(3); cameraCancel=false; }
                    catch(InvalidOperationException) { }
                }
                return;
            }
            string error;
            bool committed=cameraZero.Check(snapshot,engine.Now,out error);
            if(!engine.Active || engine.Kind!="SERIAL") error="正式测量来源已停止或切换";
            if(!committed && error==null) return;
            string id=cameraZeroId; cameraZeroId=null;
            if(error!=null) cameraCancel=true;
            Send("camera-zero-result|"+id+(error==null?"|ok":"|error|"+error));
            engine.Pipe.Note(error==null?"CAMERA_NEUTRAL：正式测量新零位已提交":"CAMERA_NEUTRAL："+error,engine.Now);
        }
    }

    private void OpenPort(string id, int baud)
    {
        try {
            using (var dialog = new Form {Text="选择设备串口", ClientSize=new Size(420,141),
                FormBorderStyle=FormBorderStyle.FixedDialog, MinimizeBox=false, MaximizeBox=false,
                StartPosition=FormStartPosition.CenterParent, ShowInTaskbar=false}) {
                var choice = new ComboBox {Left=16,Top=42,Width=175,DropDownStyle=ComboBoxStyle.DropDownList};
                var refresh = new Button {Text="刷新",Left=199,Top=40};
                var ok = new Button {Text="连接",Left=293,Top=40,DialogResult=DialogResult.OK};
                var previewOnly=new CheckBox {Text="仅预览 A5 5A / NDJSON / CSV",AutoSize=true,Left=16,Top=77,Checked=baud!=115200 && baud!=230400,Enabled=baud==115200 || baud==230400};
                var bluetooth=new CheckBox {Text="HC-05 蓝牙 D0（115200）",AutoSize=true,Left=16,Top=104,Enabled=baud==115200};
                previewOnly.CheckedChanged+=delegate { bluetooth.Enabled=!previewOnly.Checked && baud==115200; };
                Action scan = delegate {
                    var prior = choice.SelectedItem;
                    choice.Items.Clear(); choice.Items.AddRange(SerialPort.GetPortNames().OrderBy(x=>x).ToArray());
                    if (prior!=null && choice.Items.Contains(prior)) choice.SelectedItem=prior;
                    else if (choice.Items.Count>0) choice.SelectedIndex=0;
                    ok.Enabled=choice.SelectedIndex>=0;
                };
                refresh.Click += delegate { scan(); };
                dialog.Controls.AddRange(new Control[]{new Label {Text="请选择 COM 口。默认连接 D0 样机。",AutoSize=true,Top=12,Left=16}, choice,refresh,ok,previewOnly,bluetooth});
                dialog.AcceptButton=ok; scan();
                if (dialog.ShowDialog(this)!=DialogResult.OK || choice.SelectedItem==null) { Send("cancel|"+id); return; }
                if(!previewOnly.Checked) {
                    engine.StartSerial(choice.SelectedItem.ToString(),baud,bluetooth.Checked);
                    Send("cancel|"+id); display.Refresh(); return;
                }
                serial = new SerialPort(choice.SelectedItem.ToString(),baud,Parity.None,8,StopBits.One);
                serial.ReadTimeout=50; serial.ReadBufferSize=65536;
                serial.Open(); connection=id;
                Send("opened|"+id); serialTimer.Start();
            }
        } catch(Exception ex) { ClosePort(); Send("error|"+id+"|"+ex.Message); }
        finally { choosing=false; }
    }

    private void ReadAvailable(object sender, EventArgs e)
    {
        if (serial==null) return;
        try {
            int count=Math.Min(serial.BytesToRead,serialBuffer.Length);
            if (count>0) {
                int n=serial.Read(serialBuffer,0,count);
                if(n>0) Send("data|"+connection+"|"+Convert.ToBase64String(serialBuffer,0,n));
            }
        } catch(TimeoutException) { }
        catch(Exception ex) { string id=connection; ClosePort(); Send("error|"+id+"|"+ex.Message); }
    }

    private void ClosePort()
    {
        connection=null;
        var port=serial; serial=null;
        if(port!=null) { try { port.Dispose(); } catch(IOException) { } }
    }

    private void Send(string message)
    {
        if(!IsDisposed && !Disposing && view.CoreWebView2!=null) view.CoreWebView2.PostWebMessageAsString(message);
    }

    private void SaveCsv(string csv)
    {
        string temp=null;
        try {
            using(var dialog=new SaveFileDialog {Title="保存姿态数据",Filter="CSV 文件 (*.csv)|*.csv",
                DefaultExt="csv",FileName="spinal_imu_"+DateTime.Now.ToString("yyyyMMdd_HHmmss")+".csv",OverwritePrompt=true}) {
                if(dialog.ShowDialog(this)!=DialogResult.OK) return;
                string target=dialog.FileName;
                temp=Path.Combine(Path.GetDirectoryName(target),Guid.NewGuid().ToString("N")+".tmp");
                File.WriteAllText(temp,csv,new System.Text.UTF8Encoding(true));
                if(File.Exists(target)) File.Replace(temp,target,null); else File.Move(temp,target);
                temp=null;
            }
        } catch(Exception ex) { MessageBox.Show(this,"保存 CSV 失败。\n"+ex.Message,Text); }
        finally { saving=false; if(temp!=null && File.Exists(temp)) File.Delete(temp); }
    }
}
