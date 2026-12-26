using System.Diagnostics;
using System.IO;

namespace Dousic;

// Opt-in local timing only: no names, account identifiers, URLs or browser contents.
internal static class Metrics
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static string? path;

    internal static void Enable(string root)
    {
        try { Directory.CreateDirectory(root); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return; }
        path = Path.Combine(root, $"timing-{DateTime.Now:yyyyMMdd-HHmmss}-{Environment.ProcessId}.log");
        Write("start");
    }

    internal static void Write(string state)
    {
        if (path is null) return;
        try { File.AppendAllText(path, $"{Clock.ElapsedMilliseconds} {state}\n"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { path = null; }
    }
}
