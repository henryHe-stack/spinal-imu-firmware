using System;
using System.Reflection;
using NeckF103;

internal static class CameraZeroTests
{
    private static readonly Type MonitorType=typeof(DataEngine).Assembly.GetType("CameraZeroMonitor",true);
    private static object Monitor() { return Activator.CreateInstance(MonitorType,true); }
    private static object Call(object monitor,string name,params object[] args)
    { return MonitorType.GetMethod(name,BindingFlags.Instance|BindingFlags.NonPublic).Invoke(monitor,args); }
    private static ViewSnapshot Snapshot(uint reference=1,int zero=0,ulong emit=100)
    {
        return new ViewSnapshot {
            Session=new WireMessage {Boot=1,Session=2,Config=3,Registration=new SessionData {Source=1,NodeMask=7}},
            Status=new WireMessage {Emit=emit,Status=new StatusData {QuatMask=7,Nodes=new[] {
                new NodeData {Reference=reference,Zero=zero},new NodeData {Reference=reference,Zero=zero},new NodeData {Reference=reference,Zero=zero}}}},
            Relative=new WireMessage {Relative=new RelativeData {Reference=reference}}
        };
    }
    private static void Check(bool condition,string message)
    { if(!condition) throw new Exception(message); Console.WriteLine("PASS: "+message); }
    private static bool Committed(object monitor,ViewSnapshot snapshot,ulong now,out string error)
    {
        object[] args={snapshot,now,null}; bool result=(bool)Call(monitor,"Check",args); error=(string)args[2]; return result;
    }
    private static int Main()
    {
        try {
            var monitor=Monitor(); Call(monitor,"Begin",Snapshot(),1000UL); string error;
            Check(!Committed(monitor,Snapshot(),2000,out error) && error==null,"old reference and acknowledgement do not imply success");
            Check(Committed(monitor,Snapshot(2,3,200),3000,out error) && error==null,"all new node references plus relative reference confirm success");
            var partial=Snapshot(2,3,200); partial.Status.Status.Nodes[2].Reference=1;
            Check(!Committed(monitor,partial,3000,out error),"partial node commit cannot complete calibration");
            var oldRelative=Snapshot(2,3,200); oldRelative.Relative.Relative.Reference=1;
            Check(!Committed(monitor,oldRelative,3000,out error),"old relative reference cannot complete calibration");
            var lost=Snapshot(2,3,200); lost.Status.Status.QuatMask=3;
            Check(!Committed(monitor,lost,3000,out error) && error!=null,"lost IMU fails pending calibration");
            var switched=Snapshot(2,3,200); switched.Session.Session=9;
            Check(!Committed(monitor,switched,3000,out error) && error!=null,"session changes fail pending calibration");
            Check(!Committed(monitor,Snapshot(),13002000,out error) && error!=null,"timeout cannot report success");
            var sim=Snapshot(); sim.Session.Registration.Source=0;
            bool rejected=false; try { Call(Monitor(),"Begin",sim,1000UL); } catch(TargetInvocationException) { rejected=true; }
            Check(rejected,"simulation cannot request formal camera neutral");
            return 0;
        } catch(Exception ex) { Console.Error.WriteLine(ex); return 1; }
    }
}
