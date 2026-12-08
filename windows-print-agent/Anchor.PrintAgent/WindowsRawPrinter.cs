using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Anchor.PrintAgent;

public sealed class PrintSubmissionException(string message, Exception? innerException = null)
    : Exception(message, innerException);

public sealed class WindowsRawPrinter
{
    public int Print(string printerName, byte[] bytes, string documentName)
    {
        if (string.IsNullOrWhiteSpace(printerName))
            throw new InvalidOperationException("No Windows printer has been configured.");
        if (bytes.Length == 0)
            throw new InvalidOperationException("Print payload is empty.");
        if (!OpenPrinter(printerName, out var printer, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"Cannot open printer '{printerName}'.");

        try
        {
            var info = new DocInfo1 { DocumentName = documentName, DataType = "RAW" };
            var jobId = StartDocPrinter(printer, 1, info);
            if (jobId == 0)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "StartDocPrinter failed.");

            try
            {
                if (!StartPagePrinter(printer))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "StartPagePrinter failed.");
                if (!WritePrinter(printer, bytes, bytes.Length, out var written) || written != bytes.Length)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "WritePrinter failed or accepted only part of the payload.");
                if (!EndPagePrinter(printer))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "EndPagePrinter failed.");
                if (!EndDocPrinter(printer))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "EndDocPrinter failed.");
            }
            catch (Exception ex)
            {
                // StartDocPrinter succeeded: some or all bytes may have reached the
                // spooler. The caller must mark UNKNOWN rather than auto-reprint.
                throw new PrintSubmissionException(
                    "The Windows spooler accepted a document start, but completion could not be confirmed. Manual inspection is required.",
                    ex);
            }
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