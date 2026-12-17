using System;
using System.IO;
using System.Text;
using NeckF103;

internal static class MeasurementFiles
{
    internal static string Root(string build)
    {
        var parent = new DirectoryInfo(build).Parent;
        if(parent != null && Directory.Exists(Path.Combine(parent.FullName,"src","pc_f103_dashboard"))) {
            string repositoryRoot=parent.FullName;
            string repositorySamples=Path.Combine(repositoryRoot,"data","示例数据");
            Directory.CreateDirectory(repositorySamples);
            foreach(string file in Directory.GetFiles(Path.Combine(build,"samples"),"*.bin")) {
                string dest=Path.Combine(repositorySamples,Path.GetFileName(file));
                if(!File.Exists(dest)) File.Copy(file,dest);
            }
            return repositoryRoot;
        }
        if(parent != null && Directory.Exists(Path.Combine(parent.FullName,"pc_f103_dashboard"))
            && Directory.Exists(Path.Combine(parent.FullName,"data"))) return parent.FullName;
        string root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"SpinalImuDesktop","Measurement");
        string samples=Path.Combine(root,"data","示例数据");
        Directory.CreateDirectory(samples);
        foreach(string file in Directory.GetFiles(Path.Combine(build,"samples"),"*.bin")) {
            string dest=Path.Combine(samples,Path.GetFileName(file));
            if(!File.Exists(dest)) File.Copy(file,dest);
        }
        return root;
    }
}

// The measurement engine owns the device, recorder and replay clock. Slow rendering
// can discard preview bytes independently of the measurement pipeline.
internal sealed class MeasurementDisplay
{
    private readonly object gate=new object();
    private readonly MemoryStream pending=new MemoryStream();
    private readonly StringBuilder angles=new StringBuilder(), alerts=new StringBuilder();
    private bool reset=true;
    private string shown="";
    internal void Refresh() { lock(gate) reset=true; }
    internal void Append(string kind,byte[] bytes,int count)
    {
        lock(gate) {
            if(bytes==null || pending.Length+count>256*1024) { pending.SetLength(0); angles.Clear(); alerts.Clear(); reset=true; }
            if(bytes!=null && (kind=="SERIAL" || kind=="REPLAY")) pending.Write(bytes,0,count);
        }
    }
    internal void AppendAngles(WireMessage session,WireMessage message,bool driverReady)
    {
        if(session==null) return;
        var r=message.Relative; var p=r.Pairs[0];
        bool raw=(session.Registration.Capabilities&64)!=0;
        bool yzxDemo=session.Registration.Source==0 && session.Registration.Firmware==0xd1000002u;
        bool corrected=(p.Mask&2)!=0;
        bool usable=corrected || (r.Reference==0 && (p.Mask&1)!=0);
        int start=corrected?3:0;
        lock(gate) {
            if(angles.Length>65536) angles.Clear();
            angles.Append(r.Input).Append(',').Append((r.TimeFlags&1)!=0?r.Frame:message.Emit).Append(',').Append(raw?1:yzxDemo?2:0);
            for(int i=0;i<3;i++) {
                angles.Append(',');
                if(usable && p.Angles[start+i]!=int.MinValue) angles.Append(p.Angles[start+i]);
            }
            angles.Append(',');
            if(driverReady) angles.Append(message.Boot).Append('.').Append(message.Session).Append('.')
                .Append(message.Config).Append('.').Append(r.Epoch).Append('.').Append(r.Reference);
            angles.Append(',').Append(corrected?1:0).Append('\n');
        }
    }
    internal void AppendAlert(ulong time,string key,int level,int axis,int angle)
    {
        lock(gate) {
            if(alerts.Length>16384) alerts.Clear();
            alerts.Append(time).Append(',').Append(key).Append(',').Append(level).Append(',').Append(axis).Append(',').Append(angle).Append('\n');
        }
    }
    internal bool Flush(DataEngine engine,Action<string> send)
    {
        string kind=engine.Active ? engine.Kind : "";
        byte[] bytes;
        string angleRows,alertRows;
        bool restart;
        // The serial reader appends decoded angles before the corresponding
        // raw bytes. Snapshot both under the same lock order as Pipeline.Feed.
        lock(engine.Pipe.Sync)
        lock(gate) {
            restart=reset || shown!=kind; reset=false;
            if(kind.Length==0) {
                pending.SetLength(0); angles.Clear(); alerts.Clear();
                if(shown.Length!=0) send("measure-end");
                shown="";return restart;
            }
            bytes=pending.Length==0?null:pending.ToArray(); pending.SetLength(0);
            angleRows=angles.ToString(); angles.Clear(); alertRows=alerts.ToString(); alerts.Clear();
            shown=kind;
        }
        if(restart) send("measure-start|"+kind);
        if(bytes!=null) send("measure-data|"+Convert.ToBase64String(bytes));
        if(angleRows.Length!=0) send("measure-angles|"+angleRows);
        if(kind=="SERIAL" && alertRows.Length!=0) send("posture-events|"+alertRows);
        return restart;
    }
}

// Command acknowledgement alone is not proof of a new neutral reference.
internal sealed class CameraZeroMonitor
{
    private uint boot,session,config,relative;
    private uint[] nodes;
    private ulong started,statusEmit;
    internal bool SameSession(ViewSnapshot s)
    { return s.Session!=null && s.Session.Boot==boot && s.Session.Session==session && s.Session.Config==config; }
    internal void Begin(ViewSnapshot s,ulong now)
    {
        if(s.Session==null || s.Session.Registration.Source!=1 || s.Session.Registration.NodeMask!=7 ||
            s.Status==null || (s.HostFlags&1)!=0 || s.Status.Status.QuatMask!=7)
            throw new InvalidOperationException("请等待真实三节点正式测量状态及有效姿态");
        boot=s.Session.Boot; session=s.Session.Session; config=s.Session.Config; started=now;
        statusEmit=s.Status.Emit; relative=s.Relative==null?0:s.Relative.Relative.Reference;
        nodes=Array.ConvertAll(s.Status.Status.Nodes,n=>n.Reference);
    }
    internal bool Check(ViewSnapshot s,ulong now,out string error)
    {
        error=null;
        if(!SameSession(s) || (s.HostFlags&1)!=0) { error="正式测量会话已切换或链路中断"; return false; }
        if(now<started || now-started>12000000) { error="正式测量归零超时，请核对安装配准与静止条件"; return false; }
        if(s.Status==null || s.Status.Emit<=statusEmit || s.Relative==null || (s.HostFlags&4)!=0) return false;
        var status=s.Status.Status;
        if(status.QuatMask!=7) { error="归零期间节点姿态失效"; return false; }
        if(s.Relative.Relative.Reference==0 || s.Relative.Relative.Reference==relative) return false;
        for(int i=0;i<3;i++) if(status.Nodes[i].Zero!=3 || status.Nodes[i].Reference==0 || status.Nodes[i].Reference==nodes[i]) return false;
        return true;
    }
}
