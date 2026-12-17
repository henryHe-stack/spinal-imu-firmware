using System;
using System.Collections.Generic;

namespace NeckF103
{
    internal sealed class AlertDisplay
    {
        internal readonly string Text; internal readonly int Level; internal readonly ulong Events;
        internal AlertDisplay(string text,int level,ulong events) { Text=text; Level=level; Events=events; }
    }

    // Mirrors the overall policy in HostApp/js/driving-posture.js.
    internal sealed class PostureAlerts
    {
        private const double GapMs=200, HoldMs=10000;
        private const double NodRiseMs=800, NodCycleMs=1500, NodWindowMs=6000, NodAmplitude=15, NodSpeed=45, NodReturn=5, NodConfirm=12;
        private const int NodCount=3;
        private const string Waiting="等待有效实时三节点并归零";
        private static readonly string[] names={"前屈","右侧屈","左侧屈"};
        private readonly double?[] mild=new double?[3], severe=new double?[3];
        private readonly int[] levels=new int[3];
        private readonly List<Point> recent=new List<Point>();
        private readonly List<double> nods=new List<double>();
        private sealed class Point { public double Time,Angle; }
        private Point nod;
        private bool nodConfirmed;
        private double? last;
        private ulong lastArrival, events;
        private uint boot,session,config,epoch,reference;
        private AlertDisplay display=new AlertDisplay(Waiting,0,0);
        internal Action<ulong,string,int,int,int> Notify { get; set; }
        private static readonly string[] keys={"forward","right","left"};

        internal void Reset(string text=Waiting)
        {
            last=null; nod=null; nodConfirmed=false; nods.Clear(); recent.Clear();
            Array.Clear(mild,0,mild.Length); Array.Clear(severe,0,severe.Length); Array.Clear(levels,0,levels.Length);
            display=new AlertDisplay(text,0,events);
        }

        internal AlertDisplay Snapshot(ulong now)
        {
            if(last.HasValue && (now<lastArrival || now-lastArrival>GapMs*1000))
                Reset("实时数据中断，提醒暂停");
            return display;
        }

        internal void Receive(WireMessage registration,WireMessage message,ulong arrival,Action<string> note)
        {
            RelativeData rel=message.Relative;
            if(registration==null || registration.Registration.Source!=1 || registration.Registration.NodeMask!=7 ||
                rel==null || rel.Reference==0 || (rel.TimeFlags&1)==0 || (rel.Pairs[0].Mask&2)==0 ||
                rel.Pairs[0].Angles[3]==int.MinValue || Math.Abs((long)rel.Pairs[0].Angles[4])>=75000)
            { Reset(); return; }
            if(boot!=message.Boot || session!=message.Session || config!=message.Config || epoch!=rel.Epoch || reference!=rel.Reference)
            {
                Reset(); boot=message.Boot; session=message.Session; config=message.Config; epoch=rel.Epoch; reference=rel.Reference;
            }
            double t=rel.Frame/1000.0;
            Snapshot(arrival);
            if(last.HasValue && (t<last.Value || t-last.Value>GapMs)) Reset();
            if(last==t) return;
            last=t; lastArrival=arrival;
            double flexion=rel.Pairs[0].Angles[3]/1000.0,lateral=rel.Pairs[0].Angles[4]/1000.0;
            double[] values={flexion,-lateral,lateral};
            List<string> active=new List<string>(); int maximum=0;
            for(int i=0;i<values.Length;i++)
            {
                double angle=values[i];
                mild[i]=(i==0?angle>=15:angle>5)?mild[i]??t:(double?)null;
                severe[i]=angle>=(i==0?30:10)?severe[i]??t:(double?)null;
                int level=t-severe[i]>=HoldMs?2:t-mild[i]>=HoldMs?1:0;
                string label=(level==2?"二级预警":"一级预警")+" · "+names[i];
                if(level>0) active.Add(label);
                if(level>levels[i]) {
                    events++; note(label+"，"+angle.ToString("F1",System.Globalization.CultureInfo.InvariantCulture)+"°");
                    if(Notify!=null) Notify(rel.Frame,keys[i],level,i==0?0:1,rel.Pairs[0].Angles[i==0?3:4]);
                }
                levels[i]=level; maximum=Math.Max(maximum,level);
            }
            nods.RemoveAll(time=>t-time>NodWindowMs);
            int prior=nods.Count;
            DetectNod(t,flexion);
            if(nods.Count>=NodCount) { active.Add("短时间重复点头"); maximum=2; }
            if(prior<NodCount && nods.Count>=NodCount) {
                events++; note("短时间重复点头："+nods.Count+" 次 / 6 秒");
                if(Notify!=null) Notify(rel.Frame,"nod",2,0,rel.Pairs[0].Angles[3]);
            }
            string text=active.Count==0?"实时监测中":string.Join("；",active);
            if(display.Text!=text || display.Events!=events) display=new AlertDisplay(text,maximum,events);
        }

        private void DetectNod(double t,double angle)
        {
            if(nod!=null)
            {
                if(angle>=nod.Angle+NodConfirm) nodConfirmed=true;
                if(angle<=nod.Angle+NodReturn)
                {
                    if(nodConfirmed && t-nod.Time<=NodCycleMs) nods.Add(t);
                    nod=null; recent.Clear();
                }
                return;
            }
            recent.RemoveAll(p=>t-p.Time>NodRiseMs);
            if(angle>=NodAmplitude)
            {
                nod=recent.Find(p=>angle-p.Angle>=NodAmplitude && (angle-p.Angle)*1000>=NodSpeed*(t-p.Time));
                if(nod!=null) { nodConfirmed=recent[recent.Count-1].Angle>=nod.Angle+NodConfirm; return; }
            }
            recent.Add(new Point { Time=t,Angle=angle });
        }
    }
}
