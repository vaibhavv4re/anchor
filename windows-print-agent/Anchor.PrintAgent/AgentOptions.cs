namespace Anchor.PrintAgent;

public sealed class AgentOptions
{
    public string SupabaseUrl { get; set; } = "";
    public string SupabaseAnonKey { get; set; } = "";
    public string StationId { get; set; } = "";
    public string DeviceToken { get; set; } = "";
    public string StationCode { get; set; } = "";
    public string PrinterName { get; set; } = "";
    public int PollIntervalSeconds { get; set; } = 4;
    public string AgentVersion { get; set; } = "0.1.0";
}
