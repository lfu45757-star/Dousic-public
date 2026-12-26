using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using Forms = System.Windows.Forms;

namespace Dousic;

internal sealed partial class LibraryWindow
{
    private Forms.NotifyIcon? tray;
    private System.Drawing.Icon? trayIcon;
    private bool quitting;
    private bool testTrayClose;

    // Keep native snap, maximize, resizing, keyboard controls and accessibility.
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint hwnd, int attribute, ref int value, int size);

    private void MatchTitleBar()
    {
        if (SystemParameters.HighContrast) return;
        var handle = new WindowInteropHelper(this).Handle;
        void Set(int attribute, int value) => DwmSetWindowAttribute(handle, attribute, ref value, sizeof(int));
        Set(20, 1); // DWMWA_USE_IMMERSIVE_DARK_MODE
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        Set(34, -2);       // DWMWA_BORDER_COLOR: no contrasting outline
        Set(35, 0x211817); // DWMWA_CAPTION_COLOR: #171821 in COLORREF order
        Set(36, 0xedf5f7); // DWMWA_TEXT_COLOR
    }

    private bool EnsureTray()
    {
        if (tray != null) return tray.Visible;
        try
        {
            if (Environment.ProcessPath is { } path)
                trayIcon = System.Drawing.Icon.ExtractAssociatedIcon(path);
            tray = new Forms.NotifyIcon
            {
                Icon = trayIcon ?? System.Drawing.SystemIcons.Application,
                Text = "Dousic · 点击打开，右键退出",
                ContextMenuStrip = new Forms.ContextMenuStrip()
            };
            tray.ContextMenuStrip.Items.Add("打开 Dousic", null, (_, _) => RestoreWindow()).Name = "restore";
            tray.ContextMenuStrip.Items.Add("退出 Dousic", null, (_, _) => Dispatcher.BeginInvoke(Quit)).Name = "exit";
            tray.MouseClick += (_, e) =>
            {
                if (e.Button == Forms.MouseButtons.Left) RestoreWindow();
            };
            tray.Visible = true;
            return true;
        }
        catch (Exception e) when (e is InvalidOperationException
            or ArgumentException or System.IO.IOException or ExternalException)
        {
            // Do not strand a hidden process if the tray is unavailable.
            DisposeTray();
            return false;
        }
    }

    internal void RestoreWindow()
    {
        if (quitting || exitRequested) return;
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        if (!smoke) Activate();
        Metrics.Write("tray restored");
    }

    private void Quit()
    {
        Metrics.Write("quit requested");
        quitting = true;
        Close();
    }

    private void DisposeTray()
    {
        if (tray != null)
        {
            tray.Visible = false;
            tray.ContextMenuStrip?.Dispose();
            tray.Dispose();
            tray = null;
        }
        trayIcon?.Dispose();
        trayIcon = null;
    }
}
