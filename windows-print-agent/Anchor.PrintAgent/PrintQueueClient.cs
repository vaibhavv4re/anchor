using System.Net.Http.Headers;
using System.Net.Http.Json;
using Microsoft.Extensions.Options;

namespace Anchor.PrintAgent;

public sealed class PrintQueueClient(HttpClient http, IOptions<AgentOptions> options)
{
    private readonly AgentOptions _options = options.Value;

    private HttpRequestMessage Rpc(string name, object body)
    {
        var request = new HttpRequestMessage(HttpMethod.Post,
            $"{_options.SupabaseUrl.TrimEnd('/')}/rest/v1/rpc/{name}");
        request.Headers apikey = null;
        request.Headers.Add("apikey", _options.SupabaseAnonKey);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _options.SupabaseAnonKey);
        request.Content = JsonContent.Create(body);
        return request;
    }

    public async Task<IReadOnlyList<PrintJob>> ClaimAsync(string instance, CancellationToken ct)
    {
        using var request = Rpc("claim_print_jobs", new {
            p_station_id = _options.StationId, p_device_token = _options.DeviceToken,
            p_agent_instance = instance, p_limit = 3, p_lease_seconds = 90
        });
        using var response = await http.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<List<PrintJob>>(cancellationToken: ct) ?? [];
    }

    public async Task<bool> HeartbeatAsync(CancellationToken ct)
    {
        using var request = Rpc("print_station_heartbeat", new {
            p_station_id = _options.StationId, p_device_token = _options.DeviceToken,
            p_agent_version = _options.AgentVersion, p_printer_name = _options.PrinterName,
            p_capabilities = new { rawEscPos = true }
        });
        using var response = await http.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<bool>(cancellationToken: ct);
    }

    public async Task FinishAsync(string jobId, string outcome, int? spoolerJobId, string? error, CancellationToken ct)
    {
        using var request = Rpc("finish_print_job", new {
            p_station_id = _options.StationId, p_device_token = _options.DeviceToken,
            p_job_id = jobId, p_outcome = outcome, p_spooler_job_id = spoolerJobId,
            p_error = error
        });
        using var response = await http.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
    }
}

public sealed class PrintJob
{
    public string id { get; set; } = "";
    public string job_type { get; set; } = "";
    public string status { get; set; } = "";
    public System.Text.Json.JsonElement payload { get; set; }
}
