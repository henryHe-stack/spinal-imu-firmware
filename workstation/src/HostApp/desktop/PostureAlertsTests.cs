using System;
using System.Collections.Generic;
using NeckF103;

internal static class PostureAlertsTests
{
    private static readonly WireMessage Registration=new WireMessage {Registration=new SessionData {Source=1,NodeMask=7}};
    private static readonly List<string> Notes=new List<string>();
    private static void Check(bool ok,string reason) { if(!ok) throw new InvalidOperationException(reason); }
    private static AlertDisplay Sample(PostureAlerts a,int ms,int flexion,int lateral=0,uint reference=1,int mask=2,int source=1,int nodes=7)
    {
        var pair=new PairData { Mask=mask };
        pair.Angles[3]=flexion; pair.Angles[4]=lateral;
        Registration.Registration.Source=source; Registration.Registration.NodeMask=nodes;
        ulong time=(ulong)ms*1000;
        a.Receive(Registration,new WireMessage { Boot=1,Session=1,Config=1,Relative=new RelativeData {
            Frame=time,TimeFlags=7,Reference=reference,Pairs=new[]{pair}
        }},time,Notes.Add);
        return a.Snapshot(time);
    }
    private static int Main()
    {
        var a=new PostureAlerts();
        var marks=new List<string>();
        a.Notify=(time,key,level,axis,value)=>marks.Add(time+":"+key+":"+level+":"+axis+":"+value);
        for(int t=0;t<10000;t+=20) Check(Sample(a,t,15000).Level==0,"light hold fired early");
        Check(Sample(a,10000,15000).Level==1 && Notes.Count==1,"light forward threshold");
        for(int t=10020;t<20020;t+=20) Check(Sample(a,t,30000).Level==1,"severe upgrade fired early");
        Check(Sample(a,20020,30000).Level==2 && Notes.Count==2,"severe forward threshold");
        Check(marks.Count==2 && marks[0]=="10000000:forward:1:0:15000" && marks[1]=="20020000:forward:2:0:30000","alert markers match sample time and angle");
        Check(Sample(a,20040,30000,reference:2).Level==0,"new zero must restart dwell");
        Check(Sample(a,20060,30000,mask:0).Level==0,"invalid gate");
        Check(a.Snapshot(20400000).Level==0,"stale gate");
        a.Reset();
        for(int t=0;t<=10000;t+=20) Check(Sample(a,t,-35000,5000).Level==0,"extension and exactly 5 degrees must not warn");
        for(int t=10020;t<20020;t+=20) Check(Sample(a,t,0,-10000).Level==0,"right severe hold fired early");
        Check(Sample(a,20020,0,-10000).Text.Contains("二级预警 · 右侧屈"),"right severe boundary");

        a.Reset();
        for(int t=0;t<11000;t+=20) Check(Sample(a,t,35000,75000).Level==0,"near singular must not alarm");
        for(int mode=0;mode<3;mode++)
        {
            a.Reset();
            for(int t=0;t<10300;t+=20)
                Check(Sample(a,t,40000,11000,reference:mode==0?0u:1u,source:mode==1?0:1,nodes:mode==2?2:7).Level==0,
                    "no zero, simulation and missing nodes are gated");
        }
        a.Reset(); Notes.Clear();
        for(int t=0;t<4100;t+=20)
        {
            int phase=t%1200;
            int angle=phase<250?phase*80:phase<500?(500-phase)*80:0;
            Sample(a,t,angle);
        }
        Check(Notes.Count==1 && Notes[0].Contains("点头"),"three forward-return cycles should trigger once");
        Check(a.Snapshot(4400000).Level==0,"arrival timeout clears the active reminder");
        Console.WriteLine("PASS: D0 alert dwell, escalation, reference/source/validity gates, three nods and timeout");
        return 0;
    }
}
