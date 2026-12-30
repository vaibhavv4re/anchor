using Microsoft.Extensions.Options;

namespace Anchor.PrintAgent;

public sealed class PrintWorker(
    PrintQueueClient queue,
    WindowsRawPrinter printer,
    IOptions<AgentOptions> options,
    ILogger<PrintWorker> logger) : BackgroundService
{
    private readonly AgentOptions _options = options.Value;
    private readonly string _instance = $"{Environment.MachineName}-{Guid.NewGuid():N}";

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("Anchor Print Agent starting for station {Station}", _options.StationCode);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await queue.HeartbeatAsync(stoppingToken);
                var jobs = await queue.ClaimAsync(_instance, stoppingToken);
                foreach (var job in jobs)
                {
                    try
                    {
                        var bytes = EscPosPayload.Read(job.payload);
                        var spoolerId = printer.Print(_options.PrinterName, bytes, $"Anchor {job.job_type} {job.id}");
                        await queue.FinishAsync(job.id, "SPOOLER_ACCEPTED", spoolerId, null, stoppingToken);
                    }
                    catch (PrintSubmissionException ex)
                    {
                        logger.LogError(ex, "Print job {JobId} may have reached the spooler; marking UNKNOWN", job.id);
                        await queue.FinishAsync(job.id, "UNKNOWN", null, ex.Message, stoppingToken);
                    }
                    catch (Exception ex) when (ex is not OperationCanceledException)
                    {
                        logger.LogError(ex, "Print job {JobId} failed before spooler submission", job.id);
                        await queue.FinishAsync(job.id, "FAILED", null, ex.Message, stoppingToken);
                    }
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) { logger.LogWarning(ex, "Print service cycle failed; will reconnect"); }
            await Task.Delay(TimeSpan.FromSeconds(Math.Clamp(_options.PollIntervalSeconds, 2, 30)), stoppingToken);
        }
    }
}

internal static class EscPosPayload
{
    // Payload contract: { "encoding":"base64", "content":"..." }.
    // The backend owns receipt/KOT/BOT formatting; agent only transports bytes.
    public static byte[] Read(System.Text.Json.JsonElement payload)
    {
        if (!payload.TryGetProperty("content", out var content) ||
            !payload.TryGetProperty("encoding", out var encoding) ||
            encoding.GetString() != "base64")
            throw new InvalidOperationException("Print payload must contain base64 ESC/POS content.");
        return Convert.FromBase64String(content.GetString() ?? "");
    }
}