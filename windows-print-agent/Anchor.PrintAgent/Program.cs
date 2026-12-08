using Anchor.PrintAgent;

var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddWindowsService(options => options.ServiceName = "Anchor Print Agent");
builder.Services.Configure<AgentOptions>(builder.Configuration.GetSection("AnchorPrintAgent"));
builder.Services.AddHttpClient<PrintQueueClient>();
builder.Services.AddSingleton<WindowsRawPrinter>();
builder.Services.AddHostedService<PrintWorker>();
await builder.Build().RunAsync();
