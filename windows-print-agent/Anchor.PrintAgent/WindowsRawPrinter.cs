using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Anchor.PrintAgent;

public sealed class WindowsRawPrinter
{
    public int Print(string printerName, byte[] bytes, string documentName)
    {
        if (string.IsNullOrWhiteSpace(printerName))
            throw new InvalidOperationException("No Windows printer has been configured.");
        if (!OpenPrinter(printerName, out var printer, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"Cannot open printer '{printerName}'.");

        try
        {
            var info = new DocInfo1 { DocumentName = documentName, DataType = "RAW" };
            var jobId = StartDocPrinter(printer, 1, info);
            if (jobId == 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "StartDocPrinter failed.");
            try
            {
                if (!StartPagePrinter(printer)) throw new Win32Exception(Marshal.GetLastWin32Error());
                try
                {
                    if (!WritePrinter(printer, bytes, bytes.Length, out var written) || written != bytes.Length)
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "WritePrinter failed.");
                }
                finally { EndPagePrinter(printer); }
            }
            catch
            {
                // A failed write after StartDocPrinter is physically ambiguous. Caller
                // must report UNKNOWN rather than blindly reprinting this ticket.
                throw;
            }
            finally { EndDocPrinter(printer); }
            return checked((int)jobId);
        }
        finally { ClosePrinter(printer); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private sealed class DocInfo1
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string DocumentName = "Anchor";
        [MarshalAs(UnmanagedType.LPWStr)] public string? OutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string DataType = "RAW";
    }

    [DllImport("winspool.drv", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);
    [DllImport("winspool.drv", SetLastError=true)] private static extern bool ClosePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern uint StartDocPrinter(IntPtr printer, int level, [In] DocInfo1 info);
    [DllImport("winspool.drv", SetLastError=true)] private static extern bool EndDocPrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError=true)] private static extern bool StartPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError=true)] private static extern bool EndPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError=true)] private static extern bool WritePrinter(IntPtr printer, byte[] buffer, int count, out int written);
}
