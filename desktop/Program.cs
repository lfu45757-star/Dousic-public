using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace Dousic;

internal sealed record MusicProgress(string RunId, string Phase, string Message, int Read, string? Reason = null);
internal sealed record TrackCover(string? Url, string? Fallback, int Width);
internal sealed record PlayerState(string Phase, string Title = "", string Message = "", double Position = 0, double Duration = 0,
    bool CanPause = false, bool HasPosition = false, bool CanSeek = false, string TrackId = "", string RequestId = "", TrackCover? Cover = null);

internal sealed record PlayerCommand(string Type, string RequestId, double Position = 0, bool Resume = false)
{
    internal static PlayerCommand? Parse(string json)
    {
        if (json.Length is < 2 or > 512 || json[0] != '{') return null;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var obj = doc.RootElement;
            if (!obj.TryGetProperty("requestId", out var id) || id.ValueKind != JsonValueKind.String ||
                id.GetString() is not { Length: 36 } requestId || !Guid.TryParseExact(requestId, "D", out _) ||
                !obj.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String) return null;
            if (type.ValueEquals("toggle-douyin-player") && obj.TryGetProperty("resume", out var resume) &&
                resume.ValueKind is JsonValueKind.True or JsonValueKind.False)
                return new PlayerCommand("toggle", requestId, Resume: resume.GetBoolean());
            if (type.ValueEquals("seek-douyin-player") &&
                obj.TryGetProperty("position", out var time) && time.ValueKind == JsonValueKind.Number &&
                time.TryGetDouble(out var position) && double.IsFinite(position) && position is >= 0 and <= 359_999)
                return new PlayerCommand("seek", requestId, position);
        }
        catch (JsonException) { }
        return null;
    }
}

internal sealed record MusicPlayback(string Id, string Title, string Author, int DurationSeconds, string RequestId, bool Automatic = false, string? CoverKey = null)
{
    internal static MusicPlayback? Parse(string json, string type = "play-douyin-music")
    {
        if (json.Length is < 2 or > 8_192 || json[0] != '{') return null;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var obj = doc.RootElement;
            string? Get(string field) => obj.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            if (Get("type") != type || Get("id") is not { } id || !Regex.IsMatch(id, @"^(?:[0-9]{1,30}|card:[a-f0-9]{64})$") ||
                Get("requestId") is not { Length: 36 } requestId || !Guid.TryParseExact(requestId, "D", out _)) return null;
            var title = Get("title") ?? "";
            var author = Get("author") ?? "";
            var duration = obj.TryGetProperty("durationSeconds", out var time) && time.ValueKind == JsonValueKind.Number && time.TryGetInt32(out var seconds) ? seconds : 0;
            if (title.Length > 1_000 || author.Length > 150 || duration is < 0 or > 359_999) return null;
            if (id.StartsWith("card:", StringComparison.Ordinal) && (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(author) || duration == 0)) return null;
            return new MusicPlayback(id, title, author, duration, requestId,
                obj.TryGetProperty("automatic", out var automatic) && automatic.ValueKind == JsonValueKind.True,
                Get("coverKey") is { Length: >= 12 and <= 512 } key && Regex.IsMatch(key, @"^/[a-zA-Z0-9%_./-]+$") ? key : null);
        }
        catch (JsonException) { return null; }
        catch (InvalidOperationException) { return null; }
    }
}

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var smoke = args.Contains("--smoke-test", StringComparer.Ordinal);
        var app = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
        var root = smoke ? Path.Combine(Path.GetTempPath(), "Dousic-smoke-" + Guid.NewGuid().ToString("N"))
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Dousic");
        if (args.Contains("--metrics", StringComparer.Ordinal)) Metrics.Enable(root);
        // A second launch reopens the tray window rather than sharing a live profile.
        if (smoke) return app.Run(new LibraryWindow(root, true));
        using var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Dousic.Music.Show", out var first);
        if (!first) { show.Set(); return 0; }
        var window = new LibraryWindow(root, false);
        var listener = ThreadPool.RegisterWaitForSingleObject(show, (_, _) =>
            window.Dispatcher.BeginInvoke(window.RestoreWindow), null, Timeout.Infinite, false);
        try { return app.Run(window); }
        finally { listener.Unregister(null); }
    }
}

internal sealed partial class LibraryWindow : Window
{
    private const string AppDomain = "dousic-app.invalid";
    private const string AppPage = "https://" + AppDomain + "/index.html";
    private const string Favorites = "https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection";
    private const string SmokeCoverHost = "https://dousic-fixture.douyinpic.com/";
    private readonly WebView2 library = new();
    private readonly Grid views = new();
    private readonly string root;
    private readonly bool smoke;
    private bool testSamePageRecovery;
    private DouyinPane? douyin;
    private int warmTarget;
    private MusicProgress? lastProgress;
    private PlayerState lastPlayer = new("idle");
    private string currentPlaybackRequest = "";
    private string loginState = "unconfirmed";
    private bool startupLoginChecked;
    private bool switchingPane;
    private bool exitRequested;
    private bool exitReady;

    internal LibraryWindow(string root, bool smoke)
    {
        this.root = root;
        this.smoke = smoke;
        Title = "Dousic · 抖音收藏库";
        Language = XmlLanguage.GetLanguage("zh-CN");
        Width = 1200;
        Height = 820;
        MinWidth = 650;
        MinHeight = 500;
        views.Children.Add(library);
        Content = views;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Background = new SolidColorBrush(Color.FromRgb(23, 24, 33));
        SourceInitialized += (_, _) => MatchTitleBar();
        Application.Current.SessionEnding += (_, _) => quitting = true;
        if (smoke) { ShowInTaskbar = false; Opacity = 0; }
        Loaded += StartLibrary;
        void StartLibrary(object sender, RoutedEventArgs args)
        {
            Loaded -= StartLibrary;
            _ = LoadAsync();
        }
        Closing += async (_, e) =>
        {
            if (exitReady) return;
            if (exitRequested) { e.Cancel = true; return; }
            if (!quitting && (!smoke || testTrayClose) && EnsureTray())
            {
                e.Cancel = true;
                // WPF cannot change Visibility until the cancelled close has unwound.
                _ = Dispatcher.BeginInvoke(() =>
                {
                    if (!quitting && !exitRequested) HideToTray();
                });
                return;
            }
            if (douyin is null) return;
            e.Cancel = true;
            exitRequested = true;
            try { await DisposeDouyinAsync(); }
            finally { exitReady = true; _ = Dispatcher.BeginInvoke(Close); }
        };
        Closed += (_, _) => { DisposeTray(); library.Dispose(); };
    }

    private async Task LoadAsync()
    {
        try
        {
            var assets = Assets.Materialize(root);
            Metrics.Write("assets-ready");
            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(root, "LibraryProfile"),
                options: new CoreWebView2EnvironmentOptions { Language = "zh-CN" });
            await library.EnsureCoreWebView2Async(env);
            var core = library.CoreWebView2;
            Harden(core, messages: true);
            Metrics.Write("library-ready");
            core.SetVirtualHostNameToFolderMapping(AppDomain, assets, CoreWebView2HostResourceAccessKind.Deny);
            core.NavigationStarting += (_, e) => e.Cancel = !IsLibrary(e.Uri);
            core.FrameNavigationStarting += (_, e) => e.Cancel = true;
            core.NewWindowRequested += (_, e) => { e.Handled = true; OpenWork(e.Uri); };
            core.WebMessageReceived += async (_, e) =>
            {
                if (!IsLibrary(e.Source)) return;
                var message = e.WebMessageAsJson;
                if (message is "\"theme:light\"" or "\"theme:dark\"")
                {
                    ApplyTheme(message == "\"theme:light\"");
                    return;
                }
                if (ReadTrayControls(message)) return;
                if (message.StartsWith("\"library-counts:", StringComparison.Ordinal) &&
                    Regex.IsMatch(message, "^\\x22library-counts:[0-9,]{3,40}\\x22$"))
                {
                    Metrics.Write(message.Trim('"'));
                    if (int.TryParse(message.Split(':')[1].Split(',')[0], out var count))
                    {
                        warmTarget = count >= 60 ? Math.Min(count, 320) : 0;
                        if (douyin is not null) douyin.WarmTarget = warmTarget;
                    }
                    return;
                }
                if (message == "\"get-douyin-music-progress\"")
                {
                    if (lastProgress is { } progress) PublishProgress(progress);
                    PublishLogin(loginState);
                    PublishPlayer(lastPlayer);
                    _ = CheckSavedLoginAsync();
                    return;
                }
                if (exitRequested) return;
                if (message == "\"stop-douyin-music\"") { douyin?.StopMusicSync(); return; }
                if (PlayerCommand.Parse(message) is { } command)
                {
                    if (command.RequestId != currentPlaybackRequest || douyin is not { } pane) return;
                    if (command.Type == "toggle") await pane.TogglePlaybackAsync(command);
                    else if (!await pane.SeekPlaybackAsync(command) && command.RequestId == currentPlaybackRequest)
                        Send(new { type = "dousic-seek-unavailable", requestId = command.RequestId });
                    return;
                }
                if (message == "\"cancel-prepare\"") { douyin?.CancelPreparation(); return; }
                if (MusicPlayback.Parse(message, "prepare-douyin-music") is { } hint)
                {
                    if (!testSamePageRecovery && hint.RequestId == currentPlaybackRequest) douyin?.PrepareNext(hint);
                    return;
                }
                if (MusicPlayback.Parse(message) is { } playback)
                {
                    Metrics.Write(playback.Automatic ? "auto-next" : "play-request");
                    currentPlaybackRequest = playback.RequestId;
                    void Fail(string message) => PublishPlayer(new("failed", playback.Title, message, TrackId: playback.Id, RequestId: playback.RequestId));
                    if (douyin?.IsSyncActive == true)
                    {
                        Fail("请先停止同步，或等同步结束后再播放。");
                        return;
                    }
                    try
                    {
                        await OpenDouyinAsync(musicMode: true, startMusic: false, reveal: false);
                        if (currentPlaybackRequest != playback.RequestId || exitRequested) return;
                        if (douyin is { MusicMode: true } pane) await pane.PlayMusicAsync(playback);
                        else Fail("播放器尚未就绪，请稍后重试。");
                    }
                    catch { if (!exitRequested) Fail("无法连接在线音源，请检查网络后重试。"); }
                    return;
                }
                var startMusic = message == "\"start-douyin-music\"";
                if (startMusic) Metrics.Write("sync-request");
                var openLogin = message == "\"login-douyin\"";
                var showMusic = message == "\"show-douyin-music\"";
                if (!startMusic && !openLogin && !showMusic) return;
                try { await OpenDouyinAsync(musicMode: true, startMusic, openLogin: openLogin); }
                catch
                {
                    const string error = "无法打开抖音页面，请检查网络后重试。";
                    if (startMusic) PublishProgress(new MusicProgress(Guid.NewGuid().ToString("N"), "failed", error, 0, "PAGE_INIT_FAILED"));
                    else Send(new { type = "dousic-desktop-error", message = error });
                }
            };
            if (smoke)
            {
                InstallSmokeCover(core, env);
                core.NavigationCompleted += async (_, e) => await SmokeAsync(e.IsSuccess);
            }
            core.Navigate(AppPage);
        }
        catch (Exception error)
        {
            var log = TryWriteDiagnostic(error);
            if (smoke) { Application.Current.Shutdown(1); return; }
            var detail = error switch
            {
                UnauthorizedAccessException => "无法写入本地数据目录。请将发布包解压到普通用户目录后再运行，不要删除原收藏或登录配置。",
                WebView2RuntimeNotFoundException => "未找到 Microsoft Edge WebView2 Runtime。",
                IOException => "本地文件被占用或磁盘空间不足。请退出其他 Dousic 实例后重试。",
                _ => "无法初始化收藏库。请检查可用内存及 WebView2 运行环境。"
            };
            MessageBox.Show(this, $"Dousic 无法启动。{detail}\n错误代码：0x{error.HResult:X8}" +
                (log is null ? "" : "\n诊断记录：" + log), "Dousic", MessageBoxButton.OK, MessageBoxImage.Error);
            Quit();
        }
    }

    private async Task CheckSavedLoginAsync()
    {
        if (smoke || startupLoginChecked || exitRequested || douyin is not null) return;
        startupLoginChecked = true;
        if (!Directory.Exists(Path.Combine(root, "DouyinProfile", "EBWebView", "Default"))) return;
        PublishLogin("checking");
        try { await OpenDouyinAsync(musicMode: true, startMusic: false, reveal: false); }
        catch { if (!exitRequested) PublishLogin("unconfirmed"); }
    }

    private async Task OpenDouyinAsync(bool musicMode, bool startMusic, string? fixture = null, bool openLogin = false, bool reveal = true)
    {
        if (exitRequested || switchingPane) return;
        if (douyin is not null && douyin.MusicMode != musicMode)
        {
            if (douyin.IsSyncActive)
            {
                Send(new { type = "dousic-desktop-error", message = "音乐正在后台同步，请等待结束或先停止同步，再打开抖音作品页。" });
                return;
            }
            switchingPane = true;
            try { await DisposeDouyinAsync(); }
            finally { switchingPane = false; }
            if (exitRequested) return;
        }
        if (douyin is not null)
        {
            if (startMusic) douyin.StartMusicSync();
            else if (reveal)
            {
                douyin.ShowPage();
                if (openLogin) douyin.OpenLoginPage();
            }
            return;
        }
        var pane = new DouyinPane(root, Favorites, musicMode,
            (items, runId) => Send(new { type = musicMode ? "dousic-music-capture" : "dousic-desktop-capture", items, runId }),
            PublishProgress, PublishLogin, PublishPlayer, active =>
            {
                library.Visibility = active ? Visibility.Hidden : Visibility.Visible;
                if (!active) library.Focus();
            });
        pane.WarmTarget = warmTarget;
        douyin = pane;
        views.Children.Insert(0, pane);
        if (!startMusic && reveal) pane.ShowPage();
        views.UpdateLayout();
        try { await pane.InitializeAsync(startMusic, fixture, checkSavedLogin: !reveal && !startMusic); }
        catch { if (douyin == pane) await DisposeDouyinAsync(); throw; }
    }

    private async Task DisposeDouyinAsync()
    {
        if (douyin is not { } pane) return;
        douyin = null;
        try { await pane.CloseBrowserAsync(); }
        finally { views.Children.Remove(pane); Metrics.Write("pane removed"); }
    }

    private void PublishProgress(MusicProgress progress)
    {
        Metrics.Write($"sync {progress.Phase} {progress.Read} {progress.Reason}");
        lastProgress = progress;
        Send(new { type = "dousic-music-progress", runId = progress.RunId, phase = progress.Phase, message = progress.Message, read = progress.Read, reason = progress.Reason });
    }

    private void PublishLogin(string state)
    {
        Metrics.Write("session " + state);
        loginState = state;
        Send(new { type = "dousic-login-status", state });
    }

    private void PublishPlayer(PlayerState state)
    {
        if (state.RequestId != currentPlaybackRequest) return;
        if (lastPlayer.Phase != state.Phase || lastPlayer.RequestId != state.RequestId)
            Metrics.Write("player " + state.Phase);
        lastPlayer = state;
        Send(new { type = "dousic-player-state", phase = state.Phase, title = state.Title, message = state.Message,
            position = state.Position, duration = state.Duration, canPause = state.CanPause, hasPosition = state.HasPosition,
            canSeek = state.CanSeek, trackId = state.TrackId, requestId = state.RequestId,
            coverUrl = state.Cover?.Url, coverFallbackUrl = state.Cover?.Fallback, coverWidth = state.Cover?.Width });
    }

    private void Send(object message)
    {
        if (library.CoreWebView2 is { } core && IsLibrary(core.Source))
            core.PostWebMessageAsJson(JsonSerializer.Serialize(message));
    }

    internal static void Harden(CoreWebView2 core, bool messages)
    {
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = messages;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.DownloadStarting += (_, e) => e.Cancel = true;
    }

    private static bool IsLibrary(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && uri.Scheme == "https" && uri.Host == AppDomain && uri.IsDefaultPort && uri.UserInfo.Length == 0
        && uri.AbsolutePath == "/index.html";

    private static void OpenWork(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || !DouyinPane.IsDouyin(uri)) return;
        var path = uri.AbsolutePath;
        if (!Regex.IsMatch(path, @"^/(video|note)/[0-9]{1,30}$") &&
            (!Regex.IsMatch(path, @"^/music/(?:[^/\\]{1,320}-)?[0-9]{1,30}$") || Regex.IsMatch(path, @"%2f|%5c|%00", RegexOptions.IgnoreCase))) return;
        try { Process.Start(new ProcessStartInfo(uri.GetLeftPart(UriPartial.Path)) { UseShellExecute = true }); }
        catch { /* No default browser is configured. */ }
    }

    private async Task SmokeAsync(bool navigated)
    {
        try
        {
            if (!navigated) throw new InvalidOperationException("Library navigation failed.");
            var core = library.CoreWebView2;
            for (var attempt = 0; attempt < 40; attempt++)
            {
                var result = await core.ExecuteScriptAsync("""
                    document.documentElement.lang === 'zh-CN' && document.title === 'Dousic · 抖音收藏库' &&
                    document.documentElement.dataset.layout === 'music' &&
                    !document.querySelector('.sidebar,[data-source],#import,#file') &&
                    document.querySelector('#covers').checked && document.querySelector('#covers-control').hidden &&
                    getComputedStyle(document.querySelector('.shell')).display === 'block' &&
                    !document.querySelector('#desktop-actions').hidden &&
                    document.querySelector('#desktop-login').textContent === '登录抖音' && document.querySelector('#desktop-douyin').textContent === '同步收藏音乐'
                    """);
                if (result == "true")
                {
                    await SmokeMusicAsync(core);
                    await SmokePlaybackAsync(core);
                    await SmokeLatePlaybackAsync(core);
                    await SmokeMusicViewportAsync(core);
                    await SmokeProfileAsync();
                    await SmokeLongSyncAsync(core);
                    await SmokeStorageAsync(core);
                    // Exercise the same menu item used to fully exit from the tray.
                    if (tray?.ContextMenuStrip?.Items["exit"] is not { } exitItem)
                        throw new InvalidOperationException("Missing tray exit command.");
                    await SmokeHideAsync();
                    exitItem.PerformClick();
                    return;
                }
                await Task.Delay(150);
            }
            throw new InvalidOperationException("The streamlined desktop library did not render.");
        }
        catch (Exception error) { TryWriteDiagnostic(error); Application.Current.Shutdown(1); }
    }

    private async Task SmokeMusicAsync(CoreWebView2 core)
    {
        const string fixture = """
            <!doctype html><meta charset="utf-8">
            <style>
              .categories { display:flex; gap:10px; }
              .categories span { color:#a5a5a5; }
              .categories .active { color:#ff2d55; }
              .row { display:flex; align-items:flex-start; gap:14px; padding:14px; box-sizing:border-box; width:360px; height:132px; }
              .photo { object-fit:cover; width:96px; height:96px; background-repeat:no-repeat; }
              .details > div { display:block; font:16px/24px sans-serif; }
            </style>
            <main><button role="tab" aria-selected="true" aria-controls="favorites">收藏</button><div style="height:950px"></div>
            <div id="favorites"><div class="categories"><span>收藏夹</span><span>视频</span><span class="active">音乐</span><span>合集</span></div>
            <div data-e2e="favorite-music-list" style="height:5px"></div>
            <div id="music" aria-hidden="true" style="height:180px;overflow:auto">
            </div></div></main>
            <aside><div class="row"><img class="photo" alt=""><div class="details"><div>推荐内容</div><div>无关作者</div><div>00:42</div></div></div></aside>
            <script>
              document.cookie = 'dousic_smoke_session=confirmed; Max-Age=600; Path=/; Secure; SameSite=Lax';
              window.fixtureInstance = String(performance.timeOrigin);
              const playMedia = HTMLMediaElement.prototype.play;
              const pane = document.querySelector('#music');
              function cover(id) {
                return '<button type="button" class="fixture-play" style="padding:0;flex:none;position:relative"><img class="photo" ' +
                  'src="https://dousic-fixture.douyinpic.com/' + id + '-small.svg" data-srcset="https://dousic-fixture.douyinpic.com/' + id + '-large.svg 384w" alt="">' +
                  '<svg viewBox="0 0 24 24" style="position:absolute;width:28px;height:28px;top:50%;left:50%;transform:translate(-50%,-50%);pointer-events:none"><polygon points="4,2 4,22 22,12" fill="white"/></svg></button>';
              }
              async function play(event) {
                if (!event.isTrusted) return;
                const delay = window.fixtureDelay || 0;
                window.fixtureDelay = 0;
                if (delay) await new Promise(resolve => setTimeout(resolve, delay));
                const pcm = new Uint8Array(44 + 160000);
                const view = new DataView(pcm.buffer);
                for (const [offset, value] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']]) pcm.set(new TextEncoder().encode(value), offset);
                view.setUint32(4, pcm.length - 8, true); view.setUint32(16, 16, true);
                view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true);
                view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, 160000, true);
                const test = document.createElement('video');
                test.src = URL.createObjectURL(new Blob([pcm], {type:'audio/wav'}));
                await playMedia.call(test);
                document.body.dataset.fixturePlayback = test.paused || test.isConnected ? 'unexpected' : 'started';
                if (window.fixturePauseEarly) {
                  window.fixturePauseEarly = false;
                  setTimeout(() => { test.pause(); document.body.dataset.fixtureEarlyPause = 'yes'; }, 380);
                }
              }
              window.addEventListener('scroll', () => {
                pane.innerHTML = '<div class="row" id="first-card">' + cover('first') + '<div class="details"><div>@<strong>甲</strong>创作的原声</div><div>示例作者一</div><div><span style="display:contents">01:41</span></div></div></div><div style="height:700px"></div>';
                pane.querySelector('#first-card .fixture-play').addEventListener('click', play);
              }, { once: true });
              pane.addEventListener('scroll', () => {
                if (!pane.querySelector('#second-card')) {
                  pane.insertAdjacentHTML('beforeend', '<div class="row" id="second-card">' + cover('second') + '<div class="details"><div>样本歌曲二</div><div>示例作者二</div><div><span><span>00</span>:<span>29</span></span></div></div><button aria-label="取消收藏">⋯</button></div>');
                  document.querySelector('#second-card [aria-label="取消收藏"]').addEventListener('click', () => document.body.dataset.otherControl = 'clicked');
                  pane.querySelector('#second-card .fixture-play').addEventListener('click', play);
                }
              });
            </script>
            """;
        await OpenDouyinAsync(musicMode: true, startMusic: false, fixture, openLogin: true);
        var loginConfirmed = false;
        for (var poll = 0; poll < 35; poll++)
        {
            var status = await core.ExecuteScriptAsync("document.querySelector('#desktop-login-state').textContent === '已核验登录' && document.querySelector('#sync-progress').hidden");
            if (status == "true" && douyin is { IsPageShown: true, IsSyncActive: false }) { loginConfirmed = true; break; }
            await Task.Delay(150);
        }
        if (!loginConfirmed) throw new InvalidOperationException("Login should verify the session without starting synchronization.");
        douyin!.ReturnToLibrary();
        await core.ExecuteScriptAsync("document.querySelector('#desktop-douyin').click()");
        for (var poll = 0; poll < 70; poll++)
        {
            if (douyin is { IsPageShown: true }) throw new InvalidOperationException("Synchronization opened the foreground page.");
            var saved = await core.ExecuteScriptAsync("""
                document.querySelector('#covers-control').hidden && document.querySelector('#item-count').textContent === '2 首音乐' &&
                document.querySelector('#sync-progress').dataset.phase === 'running' &&
                document.querySelector('#sync-read').textContent === '2 首' &&
                document.querySelector('#sync-added').textContent === '2 首' &&
                document.querySelector('.card a') === null &&
                [...document.querySelectorAll('.card h3')].some(card => card.textContent === '@甲创作的原声') &&
                [...document.querySelectorAll('.music-card')].some(card =>
                  card.querySelector('.music-author')?.textContent === '示例作者二' &&
                  card.querySelector('.music-runtime')?.textContent === '00:29')
                """);
            if (saved == "true" && douyin is { IsPageShown: false })
            {
                await core.ExecuteScriptAsync("document.querySelector('#sync-show').click()");
                for (var show = 0; show < 25 && douyin is { IsPageShown: false }; show++) await Task.Delay(80);
                if (douyin is not { IsPageShown: true }) throw new InvalidOperationException("Could not reopen the background page.");
                douyin.ReturnToLibrary();
                if (douyin is not { IsPageShown: false, IsSyncActive: true }) throw new InvalidOperationException("Returning to the library did not keep the job in the background.");
                await core.ExecuteScriptAsync("document.querySelector('#sync-stop').click()");
                for (var stop = 0; stop < 25; stop++)
                {
                    var stopped = await core.ExecuteScriptAsync("""
                        document.querySelector('#sync-progress').dataset.phase === 'stopped' &&
                        document.querySelector('#sync-added').textContent === '2 首'
                        """);
                    if (stopped == "true" && douyin is { IsSyncActive: false }) return;
                    await Task.Delay(100);
                }
                throw new InvalidOperationException("Could not stop the background job from the music library.");
            }
            await Task.Delay(150);
        }
        throw new InvalidOperationException($"No incremental scroll results from hidden fixture. Last status: {lastProgress}");
    }

    private async Task SmokeThemeAsync(CoreWebView2 core)
    {
        foreach (var theme in new[] { "light", "dark" })
        {
            var result = await core.ExecuteScriptAsync($$"""
                (() => {
                  const toggle = document.querySelector('#theme-toggle');
                  const track = document.querySelector('#player-track').textContent;
                  toggle.click();
                  return document.documentElement.dataset.theme === '{{theme}}' &&
                    getComputedStyle(document.documentElement).colorScheme === '{{theme}}' &&
                    localStorage.getItem('dousic-theme') === '{{theme}}' &&
                    document.querySelector('#player-track').textContent === track &&
                    document.querySelector('#player-status').textContent === '已暂停' &&
                    document.querySelector('#item-count').textContent === '2 首音乐' &&
                    document.documentElement.scrollWidth <= document.documentElement.clientWidth;
                })()
                """);
            for (var n = 0; n < 20 && lightTheme != (theme == "light"); n++) await Task.Delay(50);
            if (result != "true" || lightTheme != (theme == "light"))
                throw new InvalidOperationException($"Library theme switch failed: {theme}.");
        }
    }

    private async Task SmokePlaybackAsync(CoreWebView2 core)
    {
        await core.ExecuteScriptAsync("""
            [...document.querySelectorAll('.card')].find(card => card.querySelector('h3')?.textContent === '样本歌曲二')?.querySelector('.music-play')?.click()
            """);
        for (var attempt = 0; attempt < 70; attempt++)
        {
            if (douyin is { IsPageShown: false } pane && await pane.HasPlayedFixtureAsync() &&
                await core.ExecuteScriptAsync("document.querySelector('#player-status').textContent === '正在播放' && !document.querySelector('#player-toggle').hidden") == "true")
            {
                await core.ExecuteScriptAsync("document.querySelector('#player-toggle').click()");
                await WaitPlayerAsync(core, "已暂停");
                await SmokeThemeAsync(core);
                await WaitPlaybackCheckAsync(core, """
                    (() => {
                      const cover = document.querySelector('#player-cover img');
                      const card = [...document.querySelectorAll('.card')].find(x => x.querySelector('h3')?.textContent === '样本歌曲二');
                      return cover && !cover.hidden && cover.naturalWidth === 384 && cover.src.endsWith('/second-large.svg') &&
                        card?.querySelector('.music-art img')?.src.endsWith('/second-large.svg') &&
                        document.querySelectorAll('.inline-controls button').length === 3 &&
                        document.querySelector('#player-toggle').getAttribute('aria-label') === '继续' &&
                        document.querySelector('#player-prev').getAttribute('aria-label') === '上一首' &&
                        document.querySelector('#player-next').getAttribute('aria-label') === '下一首' &&
                        document.querySelector('#player-locate svg') !== null &&
                        document.querySelector('#player-toggle svg') !== null &&
                        [...document.querySelector('#player-mode').options].map(x => x.textContent).join(',') === '顺序播放,随机播放,单曲循环' &&
                        document.querySelector('#player-mode').value === 'sequential' &&
                        !document.querySelector('#player-seek').disabled && Number(document.querySelector('#player-seek').max) === 10;
                    })()
                    """, "The inline cover and seekable timeline did not load.");
                await SmokeDragTimelineAsync(core);
                try
                {
                    await WaitPlaybackCheckAsync(core, """
                        document.querySelector('#player-meter').value > 4.7 && document.querySelector('#player-meter').value < 5.3 &&
                          document.querySelector('#player-status').textContent === '已暂停'
                        """, "Dragging did not update the paused player's actual position.", () => Math.Abs(lastPlayer.Position - 5) < 0.30);
                }
                catch (InvalidOperationException ex)
                {
                    var trace = await core.ExecuteScriptAsync("window.__smokeTimelineTrace");
                    throw new InvalidOperationException($"{ex.Message} Host: {lastPlayer}. Pointer: {trace}", ex);
                }
                // The interruption is injected into this specific fixture page. Exercise
                // same-page recovery separately from promotion of a prepared WebView.
                testSamePageRecovery = true;
                var seekedPosition = lastPlayer.Position;
                await core.ExecuteScriptAsync("document.querySelector('#player-toggle').click()");
                await WaitPlayerAsync(core, "正在播放");
                await WaitPlaybackCheckAsync(core, "document.querySelector('#player-meter').value > 4.7",
                    "The position did not advance after resuming.", () => lastPlayer.Position > seekedPosition + 0.1);
                var old = lastPlayer;
                var instance = await pane.ReadFixtureInstanceAsync();
                await SmokeNextAsync(core, "shuffle", "@甲创作的原声", "first");
                if (instance != await pane.ReadFixtureInstanceAsync() || !await pane.HasFixtureEarlyPauseAsync())
                    throw new InvalidOperationException("Shuffle did not reuse the same page and recover its interrupted track.");
                core.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "dousic-player-state", requestId = old.RequestId, trackId = old.TrackId,
                    phase = "paused", title = old.Title, message = "已暂停", canPause = true }));
                await Task.Delay(200);
                await WaitPlaybackCheckAsync(core, """
                    document.querySelector('#player-track').textContent === '@甲创作的原声' &&
                    document.querySelector('#player-toggle').getAttribute('aria-label') === '暂停'
                    """, "A previous song's delayed pause message changed the new song's controls.");
                await SmokeTransportAsync(core, "player-prev", "样本歌曲二");
                await SmokeTransportAsync(core, "player-next", "@甲创作的原声");
                // Simulate a stale virtual list after the current song starts.
                // The same queue entry must recover while the window stays hidden.
                if (!await pane.StaleFixtureAsync()) throw new InvalidOperationException("Missing fixture card.");
                await SmokeNextAsync(core, "sequential", "样本歌曲二", "second");
                if (instance == await pane.ReadFixtureInstanceAsync()) throw new InvalidOperationException("Stale collection was not refreshed.");
                instance = await pane.ReadFixtureInstanceAsync();
                await SmokeNextAsync(core, "repeat", "样本歌曲二", "second");
                if (instance != await pane.ReadFixtureInstanceAsync()) throw new InvalidOperationException("Repeat unnecessarily reloaded the page.");
                testSamePageRecovery = false;
                await SmokePreparedAsync(core, pane);
                if (douyin.IsPageShown) throw new InvalidOperationException("Inline playback left the music library.");
                return;
            }
            await Task.Delay(150);
        }
        throw new InvalidOperationException($"The linkless card could not be played while remaining in the library: {lastPlayer}");
    }

    private async Task SmokePreparedAsync(CoreWebView2 core, DouyinPane pane)
    {
        await core.ExecuteScriptAsync("""
            (() => {
              const mode = document.querySelector('#player-mode');
              mode.value = 'sequential'; mode.dispatchEvent(new Event('change'));
              [...document.querySelectorAll('.music-card')].find(card => card.querySelector('h3')?.textContent === '@甲创作的原声')?.querySelector('.music-play')?.click();
            })()
            """);
        // The standby WebView must be created under the tray host, not the main window.
        await SmokeHideAsync();
        await WaitPlaybackCheckAsync(core, "true", "The next card was not prepared.",
            () => pane.HasPreparedFixture && lastPlayer.Phase == "playing", polls: 55);
        var instance = await pane.ReadFixtureInstanceAsync();
        var request = lastPlayer.RequestId;
        await WaitPlaybackCheckAsync(core, "true", "Prepared handoff did not finish in the tray.",
            () => lastPlayer.RequestId != request && lastPlayer.Phase == "playing" &&
                lastPlayer.Title == "样本歌曲二" && lastPlayer.Position > .6, polls: 85);
        if (IsVisible || instance == await pane.ReadFixtureInstanceAsync() || !await pane.HasPlayedFixtureAsync())
            throw new InvalidOperationException("Prepared playback did not transition to the new document.");
        tray!.ContextMenuStrip!.Items["restore"]!.PerformClick();
        var restored = lastPlayer;
        await WaitPlaybackCheckAsync(core, "true", "Playback lost its clock on restore.",
            () => IsVisible && lastPlayer.RequestId == restored.RequestId &&
                lastPlayer.Phase == "playing" && lastPlayer.Position > restored.Position + .7);
        await core.ExecuteScriptAsync("document.querySelector('#player-toggle').click()");
        await WaitPlayerAsync(core, "已暂停");
        await core.ExecuteScriptAsync("document.querySelector('#player-toggle').click()");
        await WaitPlayerAsync(core, "正在播放");
        Metrics.Write("restored controls passed");
    }

    private async Task SmokeTransportAsync(CoreWebView2 core, string button, string title, System.Windows.Forms.ContextMenuStrip? menu = null)
    {
        var old = lastPlayer.RequestId;
        if (menu != null) menu.Items[button]!.PerformClick();
        else await core.ExecuteScriptAsync("document.getElementById(" + JsonSerializer.Serialize(button) + ").click()");
        await WaitPlaybackCheckAsync(core, "document.querySelector('#player-track').textContent === " + JsonSerializer.Serialize(title),
            $"Transport button {button} selected the wrong shuffle history entry.",
            () => lastPlayer.RequestId != old && lastPlayer.Phase == "playing", polls: 85);
    }

    private async Task SmokeLatePlaybackAsync(CoreWebView2 core)
    {
        if (douyin is not { } pane || !await pane.DelayFixturePlaybackAsync())
            throw new InvalidOperationException("The delayed playback fixture was not armed.");
        await core.ExecuteScriptAsync("""
            (() => {
              const mode = document.querySelector('#player-mode');
              mode.value = 'sequential'; mode.dispatchEvent(new Event('change'));
              [...document.querySelectorAll('.music-card')].find(card => card.querySelector('h3')?.textContent === '@甲创作的原声')?.querySelector('.music-play')?.click();
            })()
            """);
        await WaitPlaybackCheckAsync(core, "document.querySelector('#player-status').textContent.includes('正在等待网页确认')",
            "A late audio start should be unconfirmed, not failed.", () => lastPlayer.Phase == "unconfirmed", polls: 90);
        await WaitPlaybackCheckAsync(core, """
            document.querySelector('#player-track').textContent === '@甲创作的原声' &&
              document.querySelector('#player-status').textContent === '正在播放' &&
              !document.querySelector('#player-toggle').disabled
            """, "The playable state did not recover when the delayed audio actually started.", () => lastPlayer.Phase == "playing", polls: 80);
    }

    private static async Task SmokeMusicViewportAsync(CoreWebView2 core)
    {
        var items = Enumerable.Range(1, 300).Select(i => new { id = (7000 + i).ToString(), title = $"滚动压测 {i}", kind = "music", durationSeconds = 27 });
        core.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "dousic-music-capture", items }));
        await WaitPlaybackCheckAsync(core, """
            (() => {
              const card = document.querySelector('.music-card');
              const art = card?.querySelector('.music-art').getBoundingClientRect();
              return document.querySelector('#music-index').max === '302' && document.querySelector('#pages').hidden &&
                art?.width === 78 && art?.height === 78 && card.querySelector('h3').getBoundingClientRect().left > art.right &&
                document.querySelectorAll('.music-card').length < 50;
            })()
            """, "The large music list did not use compact virtual cards without pagination.");
        await core.ExecuteScriptAsync("""
            (() => { document.querySelector('#music-index').value = '260'; document.querySelector('#music-jump').requestSubmit(); })()
            """);
        await WaitPlaybackCheckAsync(core, """
            document.activeElement?.dataset.musicIndex === '259' &&
              document.querySelectorAll('.music-card').length < 50 && !document.querySelector('[data-music-index="0"]') &&
              document.querySelector('[data-music-index="259"]').closest('.card').querySelector('h3').textContent === '滚动压测 260'
            """, "Jumping to number 260 did not show the requested track with bounded DOM.");
        await core.ExecuteScriptAsync("window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'})");
        await WaitPlaybackCheckAsync(core, """
            !!document.querySelector('[data-music-index="301"]') && !document.querySelector('[data-music-index="0"]') &&
              document.querySelectorAll('.music-card').length < 50 && document.querySelector('#results').textContent.includes('302')
            """, "Continuous scroll could not reach the tail of the list with bounded DOM.");
        await core.ExecuteScriptAsync("""
            document.querySelector('#player-locate').click();
            """);
        await WaitPlaybackCheckAsync(core, """
            (() => {
              const card = document.activeElement?.closest('.music-card.is-current');
              const title = document.querySelector('#player-track').textContent;
              return document.documentElement.dataset.layout === 'music' &&
                card?.querySelector('h3')?.textContent === title &&
                document.activeElement.getAttribute('aria-current') === 'true' &&
                card.querySelector('.music-current-tag').textContent === '正在播放';
            })()
            """, "The player locate action did not reveal and focus the current virtualized music card.");
    }

    private async Task SmokeHideAsync()
    {
        testTrayClose = true;
        try { Close(); }
        finally { testTrayClose = false; }
        await Dispatcher.InvokeAsync(() => { }, System.Windows.Threading.DispatcherPriority.Background);
        if (IsVisible || tray?.Visible != true) throw new InvalidOperationException("Close did not minimize to the tray.");
    }

    private async Task SmokeNextAsync(CoreWebView2 core, string mode, string title, string artwork)
    {
        var before = lastPlayer;
        await core.ExecuteScriptAsync("""
            ((value) => { const mode = document.querySelector('#player-mode');
              mode.value = value; mode.dispatchEvent(new Event('change')); })(
            """ + JsonSerializer.Serialize(mode) + ")");
        if (mode == "shuffle" && douyin is { } pane && !await pane.InterruptNextFixturePlaybackAsync())
            throw new InvalidOperationException("Could not arm the shuffle test.");
        // Seek almost to the end with a real drag, then let the media element finish naturally.
        await SmokeDragTimelineAsync(core, mode == "sequential" ? .65 : .965);
        if (mode == "sequential")
        {
            await SmokeHideAsync();
            await Task.Delay(1200);
            if (lastPlayer.Phase != "playing" || lastPlayer.RequestId != before.RequestId || lastPlayer.Position < 7)
                throw new InvalidOperationException("Playback did not advance while the window was hidden.");
            Metrics.Write("tray playback advanced");
        }
        try
        {
            await WaitPlaybackCheckAsync(core, """
                (([title, artwork]) => {
                  const cover = document.querySelector('#player-cover img');
                  const button = document.querySelector('#player-toggle');
                  return document.querySelector('#player-track').textContent === title &&
                    document.querySelector('#player-status').textContent === '正在播放' &&
                    button.getAttribute('aria-label') === '暂停' && !button.disabled && document.querySelectorAll('.inline-controls button').length === 3 &&
                    !!cover && !cover.hidden && cover.naturalWidth === 384 && cover.src.endsWith('/' + artwork + '-large.svg');
                })(
                """ + JsonSerializer.Serialize(new[] { title, artwork }) + ")",
                $"After a natural end, {mode} did not start the requested song and cover ({title}).",
                () => before.RequestId != lastPlayer.RequestId && lastPlayer.Title == title && lastPlayer.Position < 8 &&
                    (mode == "repeat" || lastPlayer.Position > .5), polls: 95);
            if (mode == "sequential")
            {
                if (IsVisible) throw new InvalidOperationException("Background playback reopened the window.");
                var menu = tray!.ContextMenuStrip!;
                menu.Items["toggle"]!.PerformClick();
                await WaitPlayerAsync(core, "已暂停");
                menu.Items["toggle"]!.PerformClick();
                await WaitPlayerAsync(core, "正在播放");
                await SmokeTransportAsync(core, "prev", "@甲创作的原声", menu);
                await SmokeTransportAsync(core, "next", "样本歌曲二", menu);
                if (IsVisible) throw new InvalidOperationException("Tray controls unexpectedly restored the window.");
                Metrics.Write("tray controls passed");
                menu.Items["restore"]!.PerformClick();
                if (!IsVisible) throw new InvalidOperationException("Tray restore failed.");
            }
        }
        catch (InvalidOperationException ex)
        {
            var trace = await core.ExecuteScriptAsync("window.__smokeTimelineTrace");
            throw new InvalidOperationException($"{ex.Message} Last player state: {lastPlayer}. Pointer: {trace}", ex);
        }
    }

    private static async Task SmokeDragTimelineAsync(CoreWebView2 core, double fraction = .5)
    {
        var raw = await core.ExecuteScriptAsync("""
            (fraction => {
              const bar = document.querySelector('#player-seek');
              const addTrace = !window.__smokeTimelineTrace;
              window.__smokeTimelineTrace = [];
              if (addTrace) for (const name of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'gotpointercapture', 'lostpointercapture', 'blur', 'input', 'change']) {
                bar.addEventListener(name, e => window.__smokeTimelineTrace.push([name, e.clientX, e.pointerId, e.buttons, bar.valueAsNumber]));
              }
              const r = bar.getBoundingClientRect();
              const start = r.left + 6.5 + (r.width - 13) * bar.valueAsNumber / Number(bar.max);
              const finish = r.left + 6.5 + (r.width - 13) * fraction;
              const y = r.top + r.height / 2;
              return document.elementFromPoint(start, y) === bar ? [start, finish, y] : null;
            })(
            """ + JsonSerializer.Serialize(fraction) + ")");
        var points = JsonSerializer.Deserialize<double[]?>(raw);
        if (points is not { Length: 3 }) throw new InvalidOperationException("The range input did not receive pointer hits.");
        var (start, finish, y) = (points[0], points[1], points[2]);
        Task Dispatch(string type, double x, int buttons, string button = "left") => core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent",
            JsonSerializer.Serialize(new { type, x, y, button, buttons, clickCount = button == "left" ? 1 : 0 }));
        await Dispatch("mousePressed", start, 1);
        for (var i = 1; i <= 4; i++) await Dispatch("mouseMoved", start + (finish - start) * i / 4, 1, "none");
        await Dispatch("mouseReleased", finish, 0);
    }

    private static async Task WaitPlayerAsync(CoreWebView2 core, string expected)
    {
        var text = JsonSerializer.Serialize(expected);
        await WaitPlaybackCheckAsync(core, "document.querySelector('#player-status').textContent === " + text, "Inline player did not show " + expected);
    }

    private static async Task WaitPlaybackCheckAsync(CoreWebView2 core, string script, string error, Func<bool>? checkHost = null, int polls = 35)
    {
        for (var poll = 0; poll < polls; poll++)
        {
            if ((checkHost is null || checkHost()) && await core.ExecuteScriptAsync(script) == "true") return;
            await Task.Delay(150);
        }
        throw new InvalidOperationException(error);
    }

    internal static void InstallSmokeCover(CoreWebView2 core, CoreWebView2Environment env)
    {
        core.AddWebResourceRequestedFilter(SmokeCoverHost + "*", CoreWebView2WebResourceContext.Image, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) =>
        {
            if (!e.Request.Uri.StartsWith(SmokeCoverHost, StringComparison.Ordinal)) return;
            var name = e.Request.Uri[SmokeCoverHost.Length..];
            var size = name.EndsWith("-large.svg", StringComparison.Ordinal) ? 384 : 48;
            var color = name.StartsWith("first-", StringComparison.Ordinal) ? "#f9b587" : "#7686ee";
            var svg = $"""<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}"><rect width="{size}" height="{size}" fill="{color}"/></svg>""";
            e.Response = env.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(svg)), 200, "OK", "Content-Type: image/svg+xml");
        };
    }

    private async Task SmokeProfileAsync()
    {
        await DisposeDouyinAsync();
        PublishLogin("checking");
        const string fixture = """
            <!doctype html><meta charset="utf-8"><button aria-pressed="true">收藏</button>
            <span id="fixture-login"></span><script>
            document.querySelector('#fixture-login').textContent = document.cookie.split('; ').includes('dousic_smoke_session=confirmed') ? 'restored' : 'missing';
            </script>
            """;
        await OpenDouyinAsync(musicMode: true, startMusic: false, fixture, reveal: false);
        for (var poll = 0; poll < 40; poll++)
        {
            if (loginState == "signed-in" && douyin is { IsPageShown: false, IsSyncActive: false } pane && await pane.HasRestoredFixtureSessionAsync())
            {
                await DisposeDouyinAsync();
                return;
            }
            await Task.Delay(150);
        }
        throw new InvalidOperationException("WebView2 did not restore the synthetic persistent session after reopening the profile.");
    }

    private async Task SmokeLongSyncAsync(CoreWebView2 core)
    {
        const string fixture = """
            <!doctype html><meta charset="utf-8">
            <button role="tab" aria-selected="true">收藏</button>
            <button id="semiTabmusic" role="tab" aria-controls="semiTabPanelmusic" aria-selected="false">音乐</button>
            <div role="tabpanel" id="semiTabPanelmusic" style="height:2px" hidden></div>
            <div id="portal" style="height:220px;overflow:auto;margin-left:150px" hidden></div>
            <script>
              const list = document.querySelector('#portal');
              let clicks = 0;
              const music = document.querySelector('#semiTabmusic');
              music.onclick = () => {
                if (++clicks === 1) return; // First click arrives before hydration.
                music.setAttribute('aria-selected','true');
                document.querySelector('#semiTabPanelmusic').hidden = list.hidden = false;
              };
              list.innerHTML = Array.from({ length: 1200 }, (_, i) =>
                '<span style="display:inline-block;width:1px;height:1px;margin-left:1px" data-music-id="' + (20000+i) +
                '" title="长列表 ' + i + '"></span>').join('');
            </script>
            """;
        await OpenDouyinAsync(musicMode: true, startMusic: true, fixture, reveal: false);
        await WaitPlaybackCheckAsync(core, """
            document.querySelector('#sync-progress').dataset.phase === 'complete' &&
            document.querySelector('#sync-read').textContent === '1,200 首' &&
            document.querySelector('#sync-added').textContent === '1,200 首' &&
            document.querySelector('#music-index').max === '1502'
            """, "The 1,200-row document was not saved completely.", polls: 110);
        await DisposeDouyinAsync();
    }

    private static async Task SmokeStorageAsync(CoreWebView2 core)
    {
        // Isolated --smoke-test profile only. Query suffixes create independent
        // module instances to test cold reads and a second window's cache.
        await core.ExecuteScriptAsync("""
            (async () => {
              const first = await import('/storage.js');
              const other = await import('/storage.js?cold');
              const legacy = { id: '80001', kind: 'music', title: '旧收藏', author: '作者' };
              const card = { ...legacy, identity: 'visible-card', id: 'card:' + 'a'.repeat(64), durationSeconds: 27 };
              // Simulate a pre-upgrade works library. Music-only mode must leave it intact.
              await first.updateLibrary('browser', () => ({ library: { ...first.emptyLibrary(), items: [{id:'123', kind:'video'}] } }));
              const old = await other.readMusicLibrary();
              if (old.items.length !== 1502 || !old.items.some(x => x.id === '21199')) throw Error('cold read');
              await first.clearMusicLibrary();
              await first.updateLibraryGroup(['music', 'music-cards'], () => ({
                libraries: [legacy, card].map(item => ({ ...first.emptyLibrary(), items: [item] }))
              }));
              const restored = await other.readMusicLibrary();
              if (restored.items.length !== 2 || restored.items[1].id !== card.id) throw Error('legacy read');
              const rows = [{...legacy, title:'新标题'}, {...legacy, id:'80002'}];
              const write = await first.saveMusicBatch(rows);
              const retry = await other.saveMusicBatch(rows);
              if (write.added !== 1 || write.changed !== 2 || retry.changed || retry.added) throw Error('delta write');
              const fresh = await (await import('/storage.js?reopen')).readMusicLibrary();
              const base = await first.readLibrary('music');
              if (base.items[0].title !== '旧收藏' || fresh.items.length !== 3 ||
                  fresh.items[0].title !== '新标题' || fresh.items[2].id !== card.id) throw Error('delta reload');
              await first.saveMusicOrder(['80002', '80001']);
              const reloaded = await (await import('/storage.js?ordered')).readMusicLibrary();
              if (reloaded.items.map(row => row.id).join(',') !== '80002,80001,' + card.id) throw Error('sync order');
              await first.clearMusicLibrary();
              if ((await other.readMusicLibrary()).items.length || (await other.readLibrary('browser')).items.length !== 1)
                throw Error('isolated clear');
              return 'ok';
            })().then(value => window.storageResult = value, e => window.storageResult = String(e))
            """);
        for (var i = 0; i < 60; i++)
        {
            var result = await core.ExecuteScriptAsync("window.storageResult");
            if (result == "\"ok\"") return;
            if (result != "null") throw new InvalidOperationException("Storage regression: " + result);
            await Task.Delay(100);
        }
        throw new InvalidOperationException("Storage test timed out.");
    }

    private string? TryWriteDiagnostic(Exception error)
    {
        foreach (var directory in new[] { root, Path.GetTempPath() })
        {
            try
            {
                Directory.CreateDirectory(directory);
                var path = Path.Combine(directory, smoke ? "startup-error.log" : $"Dousic-startup-{DateTime.Now:yyyyMMdd-HHmmss-fff}.log");
                File.WriteAllText(path, error.ToString());
                return path;
            }
            catch (Exception e) when (e is UnauthorizedAccessException or IOException) { }
        }
        return null;
    }

}

internal sealed partial class DouyinPane : ContentControl, IDisposable
{
    private static readonly TimeSpan LoginPause = TimeSpan.FromMilliseconds(1500);
    private SemaphoreSlim? playerPulse;
    private void WakePlayer()
    {
        if (playerPulse is { CurrentCount: 0 } pulse) pulse.Release();
    }
    private readonly Grid browserHost = new();
    private WebView2CompositionControl browser = new();
    private string? fixtureHtml;
    private readonly Button capture = new() { Content = "读取已加载的作品", Padding = new Thickness(12, 5, 12, 5), IsEnabled = false };
    private readonly TextBlock status = new() { Text = "如有提示，请在抖音登录，然后等待收藏列表加载。", VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap, Foreground = Brushes.White };
    private readonly string root;
    private readonly string favorites;
    private readonly Action<JsonElement, string?> deliver;
    private readonly Action<MusicProgress> reportToLibrary;
    private readonly Action<string> reportLogin;
    private readonly Action<PlayerState> reportPlayer;
    private readonly Action<bool> showPage;
    private CoreWebView2Environment? environment;
    private CancellationTokenSource? musicSync;
    private CancellationTokenSource? loginWatch;
    private CancellationTokenSource? playbackSearch;
    private CancellationTokenSource? playbackWatch;
    private string? playbackSource;
    private MusicPlayback? playerMusic;
    // A request still searching for a row has not dispatched any media click.
    // Only retire the request actually armed in this document.
    private string? armedRequest;
    private TrackCover? playerCover;
    private PlayerState playerState = new("idle");
    private bool loginWatchInBackground;
    private MusicProgress? lastReport;
    private string musicRunId = "";
    private int musicRead;
    private bool closed;
    private bool startWhenReady;
    private bool navigationFailed;
    private bool refreshPending;
    private ulong? currentNavigation;
    private bool smokeFixture;
    private bool busy;
    internal bool MusicMode { get; }
    internal int WarmTarget { get; set; }
    internal bool IsSyncActive => musicSync is not null;
    internal bool IsPageShown { get; private set; }

    internal DouyinPane(string root, string favorites, bool musicMode, Action<JsonElement, string?> deliver,
        Action<MusicProgress> reportToLibrary, Action<string> reportLogin, Action<PlayerState> reportPlayer, Action<bool> showPage)
    {
        this.root = root; this.favorites = favorites; this.deliver = deliver; this.reportToLibrary = reportToLibrary;
        this.reportLogin = reportLogin;
        this.reportPlayer = reportPlayer;
        this.showPage = showPage;
        MusicMode = musicMode;
        IsHitTestVisible = false;
        Language = XmlLanguage.GetLanguage("zh-CN");
        HorizontalContentAlignment = HorizontalAlignment.Stretch;
        VerticalContentAlignment = VerticalAlignment.Stretch;
        var toolbar = new DockPanel { Background = new SolidColorBrush(Color.FromRgb(33, 30, 29)), Margin = new Thickness(0), LastChildFill = true };
        var back = new Button { Content = "返回收藏库", Padding = new Thickness(10, 5, 10, 5), Margin = new Thickness(9, 8, 5, 8) };
        back.Click += (_, _) => ReturnToLibrary();
        var reopen = new Button { Content = "返回收藏页", Padding = new Thickness(10, 5, 10, 5), Margin = new Thickness(9, 8, 5, 8) };
        reopen.Click += (_, _) => browser.CoreWebView2?.Navigate(favorites);
        capture.Margin = new Thickness(5, 8, 12, 8);
        if (MusicMode) status.Text = "请按抖音页面提示登录。登录完成后返回收藏库，再手动开始同步。";
        else capture.Click += async (_, _) => await CaptureAsync();
        toolbar.Children.Add(back); toolbar.Children.Add(reopen);
        if (!MusicMode) toolbar.Children.Add(capture);
        toolbar.Children.Add(status);
        var layout = new DockPanel { Background = new SolidColorBrush(Color.FromRgb(17, 18, 18)) };
        DockPanel.SetDock(toolbar, Dock.Top);
        browserHost.Children.Add(browser);
        layout.Children.Add(toolbar); layout.Children.Add(browserHost);
        Content = layout;
    }

    internal async Task InitializeAsync(bool startMusic, string? fixture, bool checkSavedLogin)
    {
        var env = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(root, "DouyinProfile"));
        if (closed) return;
        environment = env;
        fixtureHtml = fixture;
        smokeFixture = fixture is not null;
        if (!await InitializeViewAsync(browser, env)) return;
        browser.CoreWebView2.Navigate(favorites);
        if (startMusic || startWhenReady) StartMusicSync(navigateIfNeeded: false);
        else StartLoginWatch(checkSavedLogin && !IsPageShown);
    }

    private async Task<bool> InitializeViewAsync(WebView2CompositionControl view, CoreWebView2Environment env)
    {
        var options = env.CreateCoreWebView2ControllerOptions();
        options.ProfileName = "Default";
        options.IsInPrivateModeEnabled = false;
        await view.EnsureCoreWebView2Async(env, options);
        if (closed || (browser != view && pending?.View != view)) return false;
        var core = view.CoreWebView2;
        LibraryWindow.Harden(core, messages: false);
        Metrics.Write("source-view-created");
        try { core.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low; }
        catch (NotImplementedException) { /* Older WebView2 runtimes. */ }
        if (MusicMode)
        {
            await core.AddScriptToExecuteOnDocumentCreatedAsync(Assets.Text("inline-playback.js"));
            await core.AddScriptToExecuteOnDocumentCreatedAsync(ReaderScript.Value);
        }
        if (closed) return false;
        if (fixtureHtml is { } fixture)
        {
            // Used only by --smoke-test with an isolated profile. No remote assets are requested.
            LibraryWindow.InstallSmokeCover(core, env);
            core.AddWebResourceRequestedFilter("https://www.douyin.com/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (_, e) =>
            {
                var isPage = e.Request.Uri == favorites;
                var bytes = isPage ? System.Text.Encoding.UTF8.GetBytes(fixture) : Array.Empty<byte>();
                e.Response = env.CreateWebResourceResponse(new MemoryStream(bytes), isPage ? 200 : 404, isPage ? "OK" : "Not Found", "Content-Type: text/html; charset=utf-8");
            };
        }
        core.NavigationStarting += (_, e) =>
        {
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) || !IsDouyin(uri)) { e.Cancel = true; return; }
            if (!ReferenceEquals(browser, view)) return;
            Metrics.Write("source-navigation");
            currentNavigation = e.NavigationId;
            navigationFailed = false;
            if (!MusicMode) capture.IsEnabled = false;
        };
        core.ContentLoading += (_, e) =>
        {
            if (browser == view && currentNavigation == e.NavigationId)
            {
                refreshPending = false;
                armedRequest = null;
            }
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (browser != view || currentNavigation != e.NavigationId) return;
            refreshPending = false;
            if (!MusicMode) capture.IsEnabled = e.IsSuccess && !busy;
            Metrics.Write(e.IsSuccess ? "source-ready" : $"source-status {e.WebErrorStatus}");
            if (e.IsSuccess) navigationFailed = false;
            if (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
            {
                navigationFailed = true;
                status.Text = "抖音页面加载失败，请检查网络后点击「返回收藏页」重试。";
            }
        };
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (ReferenceEquals(browser, view) && Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) && IsDouyin(uri)) core.Navigate(uri.AbsoluteUri);
        };
        return true;
    }

    internal async Task<bool> HasRestoredFixtureSessionAsync() => smokeFixture && browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("document.querySelector('#fixture-login')?.textContent === 'restored'") == "true";

    internal async Task<bool> HasPlayedFixtureAsync() => smokeFixture && browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("document.body.dataset.fixturePlayback === 'started' && !document.body.dataset.otherControl") == "true";

    internal Task<string> ReadFixtureInstanceAsync() => smokeFixture && browser.CoreWebView2 is { } core
        ? core.ExecuteScriptAsync("window.fixtureInstance") : Task.FromResult("");

    internal async Task<bool> StaleFixtureAsync() => smokeFixture && browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("!!(document.querySelector('#second-card .details div').textContent = '过期卡片')") == "true";

    internal async Task<bool> DelayFixturePlaybackAsync() => smokeFixture && browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("window.fixtureDelay = 12000; true") == "true";

    internal async Task<bool> InterruptNextFixturePlaybackAsync() => smokeFixture &&
        browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("window.fixturePauseEarly = true; true") == "true";

    internal async Task<bool> HasFixtureEarlyPauseAsync() => smokeFixture && browser.CoreWebView2 is { } core &&
        await core.ExecuteScriptAsync("document.body.dataset.fixtureEarlyPause === 'yes'") == "true";

    internal void ShowPage()
    {
        if (closed) return;
        CancelPreparation();
        IsPageShown = true;
        IsHitTestVisible = true;
        System.Windows.Input.KeyboardNavigation.SetTabNavigation(this, System.Windows.Input.KeyboardNavigationMode.Continue);
        showPage(true);
        browser.Focus();
        StartLoginWatch();
    }

    internal void OpenLoginPage()
    {
        if (closed || IsSyncActive || browser.CoreWebView2 is not { } core) return;
        if (navigationFailed || !IsProfilePage(core.Source)) core.Navigate(favorites);
        StartLoginWatch();
    }

    public void Dispose()
    {
        if (closed) return;
        ReturnToLibrary();
        CancelPlayerJobs();
        if (playerState.Phase != "idle") ReportPlayer(new("idle"));
        closed = true;
        StopLoginWatch();
        musicSync?.Cancel();
        browser.Dispose();
    }

    internal async Task CloseBrowserAsync()
    {
        // Don't re-enter WebView2 from BrowserProcessExited while WPF is
        // tearing down its native child window. Wait on the process handle only.
        Process? process = null;
        try
        {
            if (browser.CoreWebView2 is { } core)
                process = Process.GetProcessById(checked((int)core.BrowserProcessId));
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or System.Runtime.InteropServices.COMException) { }
        using (process)
        {
            Metrics.Write("pane closing");
            Dispose();
            Metrics.Write("pane disposed");
            if (process is null) return;
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try { await process.WaitForExitAsync(limit.Token); }
            catch (Exception ex) when (ex is OperationCanceledException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
            Metrics.Write("pane released");
        }
    }

    internal void ReturnToLibrary()
    {
        if (closed || !IsPageShown) return;
        // Leave the browser laid out behind the library. Collapsing it would stop rendering-dependent scroll callbacks.
        IsPageShown = false;
        IsHitTestVisible = false;
        System.Windows.Input.KeyboardNavigation.SetTabNavigation(this, System.Windows.Input.KeyboardNavigationMode.None);
        StopLoginWatch();
        showPage(false);
    }

    internal static bool IsDouyin(Uri uri) => uri.Scheme == "https" && uri.Host == "www.douyin.com"
        && uri.IsDefaultPort && uri.UserInfo.Length == 0;

    private static bool IsFirstPartyPage(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri) && IsDouyin(uri);

    private static bool IsProfilePage(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri) && IsDouyin(uri)
        && Regex.IsMatch(uri.AbsolutePath.TrimEnd('/'), @"^/user/[A-Za-z0-9_.-]{1,160}$");

    // Install once per document instead of transferring the entire reader on every poll.
    private static readonly Lazy<string> ReaderScript = new(() =>
        "(() => { if (window.top !== window || location.origin !== 'https://www.douyin.com') return;\n" +
        Assets.Text("music-page.js").Replace("export function ", "function ", StringComparison.Ordinal) +
        "\nObject.defineProperty(window, '__dousicReadMusic', { value: createMusicReader() }); })()");

    private static string InvokeReader(string options) => "window.__dousicReadMusic?.(" + options + ")";

    private static object TrackQuery(MusicPlayback track) => new { id = track.Id, title = track.Title, author = track.Author, durationSeconds = track.DurationSeconds, coverKey = track.CoverKey };

    private void ReportPlayer(PlayerState state)
    {
        if (playerMusic is { } track)
            state = state with { TrackId = track.Id, RequestId = track.RequestId, Cover = playerCover };
        if (closed || state == playerState) return;
        playerState = state;
        reportPlayer(state);
    }

    private void CancelPlayerJobs()
    {
        CancelPreparation();
        var search = playbackSearch;
        var watch = playbackWatch;
        playbackSearch = null;
        playbackWatch = null;
        playbackSource = null;
        search?.Cancel();
        watch?.Cancel();
    }

    private void StopPlaybackForSync()
    {
        var active = playbackWatch is not null || playbackSearch is not null || playerState.Phase is "playing" or "paused";
        CancelPlayerJobs();
        if (!closed && browser.CoreWebView2 is { } core && IsFirstPartyPage(core.Source) && (active || core.IsDocumentPlayingAudio))
        {
            refreshPending = true;
            core.Navigate(favorites);
        }
        if (playerMusic is { } track)
            ReportPlayer(new("stopped", track.Title, "已停止", Duration: playerState.Duration > 0 ? playerState.Duration : track.DurationSeconds, HasPosition: true));
        else ReportPlayer(new("idle"));
    }

    internal async Task TogglePlaybackAsync(PlayerCommand command)
    {
        if (closed || playbackWatch is null || playerState.RequestId != command.RequestId || !playerState.CanPause || browser.CoreWebView2 is not { } core ||
            core.Source != playbackSource || !IsFirstPartyPage(core.Source)) return;
        try { await core.ExecuteScriptAsync("window.__dousicPlayback?.toggle(" + (command.Resume ? "true" : "false") + "," + JsonSerializer.Serialize(command.RequestId) + ")"); }
        catch { /* The player monitor will notice navigation or an unavailable player. */ }
        finally { WakePlayer(); }
    }

    internal async Task<bool> SeekPlaybackAsync(PlayerCommand seek)
    {
        if (closed || playbackWatch is null || !playerState.CanSeek || playerState.RequestId != seek.RequestId ||
            playbackSource is not { } source || browser.CoreWebView2 is not { } core ||
            core.Source != source || !IsFirstPartyPage(source)) return false;
        try
        {
            return await core.ExecuteScriptAsync("window.__dousicPlayback?.seek(" + JsonSerializer.Serialize(seek.Position) + "," + JsonSerializer.Serialize(seek.RequestId) + ")")
                .WaitAsync(TimeSpan.FromSeconds(4)) == "true";
        }
        catch { return false; }
        finally { WakePlayer(); }
    }

    private void StartPlayerWatch(CoreWebView2 core, MusicPlayback track, string source)
    {
        playbackWatch?.Cancel();
        playbackSource = source;
        playbackWatch = new CancellationTokenSource();
        _ = WatchPlayerAsync(playbackWatch, core, track, source);
    }

    private async Task WatchPlayerAsync(CancellationTokenSource job, CoreWebView2 core, MusicPlayback track, string source)
    {
        var token = job.Token;
        var elapsed = Stopwatch.StartNew();
        var started = false;
        var quiet = 0;
        var finalPolls = 0;
        using var pulse = new SemaphoreSlim(0, 1);
        playerPulse = pulse;
        var previousAudible = core.IsDocumentPlayingAudio;
        long lastAudioAt = -10_000;
        void TrackAudible(object? _, object __)
        {
            if (core.Source != source) return;
            if (playbackWatch == job) WakePlayer();
            if (!core.IsDocumentPlayingAudio) previousAudible = false;
            else if (!previousAudible) lastAudioAt = elapsed.ElapsedMilliseconds;
        }
        core.IsDocumentPlayingAudioChanged += TrackAudible;
        try
        {
            while (!closed && IsFirstPartyPage(core.Source))
            {
                // Audio transitions and user controls wake the sampler immediately;
                // silent media and pages without events still have a fallback clock.
                var interval = !started ? (elapsed.ElapsedMilliseconds < 500 ? 60 : elapsed.ElapsedMilliseconds < 2_000 ? 240 : 1_350) :
                    playerState.Phase switch { "paused" => 4_000, "buffering" => 350, "unconfirmed" => 1_500, _ => 800 };
                if (playerState is { Phase: "playing", HasPosition: true, Duration: > 0 } state &&
                    state.Duration - state.Position is >= 0 and < .8)
                {
                    if (finalPolls++ < 6) interval = Math.Max(35, (int)((state.Duration - state.Position) * 1000) + 10);
                }
                else finalPolls = 0;
                await pulse.WaitAsync(interval, token);
                if (core.Source != source) break;
                if (!core.IsDocumentPlayingAudio) previousAudible = false;
                else if (!previousAudible) lastAudioAt = elapsed.ElapsedMilliseconds;
                var audible = elapsed.ElapsedMilliseconds - lastAudioAt < 2_500;
                string raw;
                try
                {
                    raw = await core.ExecuteScriptAsync("window.__dousicPlayback?.sample(" + (audible ? "true" : "false") + "," +
                        JsonSerializer.Serialize(track.RequestId) + "," + (IsPageShown ? "false" : "true") + ")")
                        .WaitAsync(TimeSpan.FromSeconds(6), token);
                }
                catch (TimeoutException) { raw = "null"; }
                token.ThrowIfCancellationRequested();
                using var data = JsonDocument.Parse(raw);
                var media = data.RootElement;
                if (media.ValueKind == JsonValueKind.Object)
                {
                    var paused = media.GetProperty("paused").GetBoolean();
                    var ended = media.GetProperty("ended").GetBoolean();
                    var time = media.GetProperty("position");
                    var hasPosition = time.ValueKind == JsonValueKind.Number;
                    var position = hasPosition ? time.GetDouble() : 0;
                    var duration = Math.Max(0, media.GetProperty("duration").GetDouble());
                    var canSeek = media.GetProperty("canSeek").GetBoolean();
                    var canPause = media.GetProperty("canPause").GetBoolean();
                    var buffering = media.TryGetProperty("buffering", out var blocked) && blocked.ValueKind == JsonValueKind.True;
                    if (!paused) started = true;
                    if (ended && started) { ReportPlayer(new("ended", track.Title, "播放结束", position, duration, HasPosition: hasPosition)); return; }
                    if (started)
                    {
                        quiet = 0;
                        ReportPlayer(new(buffering ? "buffering" : paused ? "paused" : "playing", track.Title, buffering ? "音源正在缓冲，正在尝试恢复…" : paused ? "已暂停" :
                            hasPosition ? "正在播放" : "网页正在播放 · 暂无法读取进度",
                            position, duration > 0 ? duration : track.DurationSeconds, CanPause: canPause, HasPosition: hasPosition, CanSeek: canSeek));
                        continue;
                    }
                }
                if (audible)
                {
                    started = true;
                    quiet = 0;
                    ReportPlayer(new("playing", track.Title, "网页正在播放 · 暂无法读取进度", Duration: track.DurationSeconds));
                    continue;
                }
                if (started && ++quiet >= 5)
                    ReportPlayer(new("unconfirmed", track.Title, "暂未检测到音源活动，仍在检查播放状态…", Duration: track.DurationSeconds));
                else if (!started && elapsed.Elapsed >= TimeSpan.FromSeconds(8))
                    ReportPlayer(new("unconfirmed", track.Title, "已向抖音请求播放，正在等待网页确认…", Duration: track.DurationSeconds));
            }
            if (!closed && playbackWatch == job) ReportPlayer(new("finished", track.Title, "音源页面已切换，播放结束。"));
        }
        catch (OperationCanceledException) { }
        catch { if (!closed && playbackWatch == job) ReportPlayer(new("unconfirmed", track.Title, "暂无法读取网页播放状态，可切换曲目重试。", Duration: track.DurationSeconds)); }
        finally
        {
            try { core.IsDocumentPlayingAudioChanged -= TrackAudible; } catch (InvalidOperationException) { }
            if (playerPulse == pulse) playerPulse = null;
            if (playbackWatch == job) { playbackWatch = null; playbackSource = null; }
            job.Dispose();
        }
    }

    internal async Task PlayMusicAsync(MusicPlayback track)
    {
        if (closed || !MusicMode || IsSyncActive) return;
        ReturnToLibrary();
        var prepared = AdoptPrepared(track, out var located);
        var previous = prepared ? null : armedRequest;
        if (prepared) armedRequest = null;
        CancelPlayerJobs();
        playerMusic = track;
        playerCover = null;
        using var job = new CancellationTokenSource(TimeSpan.FromSeconds(55));
        playbackSearch = job;
        var token = job.Token;
        StopLoginWatch();
        ReportPlayer(new("opening", track.Title, "正在定位收藏歌曲…", Duration: track.DurationSeconds));
        var openedFavorites = false;
        var musicAttempts = 0;
        var primed = false;
        var rewound = false;
        var searchingFromCurrent = false;
        var highlighted = located;
        var relocated = false;
        var reloaded = false;
        var consecutiveEmpty = 0;
        var idleRounds = 0;
        var checkedStart = false;
        var advances = 0;
        try
        {
            for (var wait = 0; wait < 16 && browser.CoreWebView2 is null; wait++) await Task.Delay(400, token);
            if (browser.CoreWebView2 is not { } core) throw new InvalidOperationException("Player view is not ready.");
            // Reuse a healthy page for nearby songs. A recycled/empty list may
            // outlive the old player. Retry the SAME request once from a fresh
            // collection, without consuming another queue entry or timer budget.
            bool RetryLookup(string reason)
            {
                if (reloaded || closed || playbackSearch != job || IsPageShown || token.IsCancellationRequested)
                    return false;
                reloaded = true;
                openedFavorites = primed = rewound = highlighted = relocated = searchingFromCurrent = false;
                checkedStart = false;
                advances = consecutiveEmpty = idleRounds = musicAttempts = 0;
                Metrics.Write("lookup-retry " + reason);
                ReportPlayer(new("opening", track.Title, "正在重新载入收藏列表并定位歌曲…", Duration: track.DurationSeconds));
                refreshPending = true;
                core.Navigate(favorites);
                return true;
            }

            // Repeat also reuses the page, but only after the old media is safely retired.
            if (IsProfilePage(core.Source) && previous is not null)
            {
                try
                {
                    searchingFromCurrent = await core.ExecuteScriptAsync("window.__dousicPlayback?.retire(" + JsonSerializer.Serialize(previous) + ")")
                        .WaitAsync(TimeSpan.FromSeconds(3), token) == "true";
                }
                catch (TimeoutException) { }
            }
            token.ThrowIfCancellationRequested();
            if (searchingFromCurrent) armedRequest = null;
            if (!refreshPending && (!IsProfilePage(core.Source) || (previous is not null && !searchingFromCurrent)))
            {
                refreshPending = true;
                core.Navigate(favorites);
            }
            var blankClock = new Stopwatch();
            var loadingClock = new Stopwatch();
            var retryTab = Stopwatch.StartNew();
            var checkedTab = false;
            rewound = prepared || searchingFromCurrent;
            var delay = 0;
            while (!closed)
            {
                await Task.Delay(delay, token);
                delay = 150;
                if (refreshPending) { blankClock.Reset(); continue; }
                if (!IsFirstPartyPage(core.Source)) continue;
                var source = core.Source;
                var args = JsonSerializer.Serialize(new
                {
                    playback = TrackQuery(track),
                    highlight = !highlighted, rewind = !rewound, advance = rewound,
                    allowFavorites = !openedFavorites, allowOpen = musicAttempts < 4 && (!checkedTab || retryTab.ElapsedMilliseconds >= 1100), prime = !primed
                });
                var raw = await core.ExecuteScriptAsync(InvokeReader(args)).WaitAsync(TimeSpan.FromSeconds(10), token);
                token.ThrowIfCancellationRequested();
                using var doc = JsonDocument.Parse(raw);
                var result = doc.RootElement;
                if (result.ValueKind != JsonValueKind.Object) continue;
                var state = ReadText(result, "status");
                if (state is "opening-favorites" or "play-located" or "play-control" or "priming" or "opening")
                    Metrics.Write("lookup " + state);
                if (state is not ("no-tab" or "not-favorites" or "unreadable" or "no-links")) blankClock.Reset();
                if (state != "empty") consecutiveEmpty = 0;
                if (state == "opening-favorites") { openedFavorites = true; continue; }
                // Check for rows promptly, but don't click the tab on every poll.
                if (state == "opening") { musicAttempts++; checkedTab = true; retryTab.Restart(); continue; }
                if (state == "priming") { primed = true; continue; }
                if (source != core.Source) continue;
                if (state is "needs-login" or "verification")
                {
                    reportLogin(state);
                    ReportPlayer(new("failed", track.Title, "登录或验证已失效。请先点「登录抖音」，完成后再播放。"));
                    return;
                }
                if (state == "play-located") { highlighted = true; idleRounds = 0; delay = 70; continue; }
                if (state == "play-manual")
                {
                    if (!relocated) { relocated = true; highlighted = false; delay = 220; continue; }
                    if (RetryLookup("control")) continue;
                    ReportPlayer(new("failed", track.Title, "找到了歌曲，但网页没有可识别的播放控件，未开启播放。"));
                    return;
                }
                if (state == "play-ambiguous") { ReportPlayer(new("failed", track.Title, "存在多首同名、同作者、同时长的曲目，无法可靠匹配。")); return; }
                if (state == "play-control" && highlighted && !IsPageShown && result.TryGetProperty("x", out var xValue) &&
                    result.TryGetProperty("y", out var yValue) && xValue.TryGetDouble(out var x) && yValue.TryGetDouble(out var y) &&
                    double.IsFinite(x) && double.IsFinite(y) && x is >= 0 and < 16384 && y is >= 0 and < 16384)
                {
                    playerCover = ReadCover(result);
                    armedRequest = track.RequestId;
                    await core.ExecuteScriptAsync("window.__dousicPlayback?.arm(" + JsonSerializer.Serialize(source) + "," + JsonSerializer.Serialize(track.RequestId) + "," + track.DurationSeconds + "," + (track.Automatic ? "true" : "false") + ")")
                        .WaitAsync(TimeSpan.FromSeconds(5), token);
                    token.ThrowIfCancellationRequested();
                    if (source != core.Source || IsPageShown) continue;
                    core.IsMuted = false;
                    ReportPlayer(new("opening", track.Title, "已定位歌曲，正在等待网页播放…", Duration: track.DurationSeconds));
                    StartPlayerWatch(core, track, source);
                    await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", JsonSerializer.Serialize(new { type = "mousePressed", x, y, button = "left", buttons = 1, clickCount = 1 }));
                    await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", JsonSerializer.Serialize(new { type = "mouseReleased", x, y, button = "left", buttons = 0, clickCount = 1 }));
                    token.ThrowIfCancellationRequested();
                    return;
                }
                if (state == "empty")
                {
                    delay = 650;
                    if (++consecutiveEmpty < 3 || RetryLookup("empty")) continue;
                    ReportPlayer(new("failed", track.Title, "在线收藏列表为空，找不到该歌曲。"));
                    return;
                }
                if (state == "play-search")
                {
                    var moved = result.TryGetProperty("moved", out var scroll) && scroll.ValueKind == JsonValueKind.True;
                    rewound = true;
                    highlighted = false;
                    // Time spent advancing a large virtual list is not a stale page.
                    // Only rewind or refresh after the list actually stops moving.
                    if (result.TryGetProperty("atStart", out var start) && start.ValueKind == JsonValueKind.True)
                        checkedStart = true;
                    if (moved) { advances++; idleRounds = 0; loadingClock.Reset(); delay = 85; continue; }
                    if (result.TryGetProperty("loading", out var loading) && loading.ValueKind == JsonValueKind.True)
                    {
                        if (!loadingClock.IsRunning) loadingClock.Start();
                        if (loadingClock.ElapsedMilliseconds < 4000) { delay = 320; continue; }
                    }
                    else loadingClock.Reset();
                    idleRounds++;
                    var markers = result.TryGetProperty("durationMarkers", out var count) && count.TryGetInt32(out var n) ? n : 0;
                    if (idleRounds == 1) Metrics.Write($"lookup idle moves={advances} start={checkedStart} markers={markers}");
                    delay = idleRounds switch { 1 => 110, 2 => 220, 3 => 450, _ => 650 };
                    // Virtual lists may hide earlier rows. Check the beginning
                    // before deciding the document is stale (shuffle / previous).
                    if ((searchingFromCurrent || prepared) && !checkedStart && idleRounds >= 4)
                    {
                        checkedStart = true;
                        rewound = false;
                        idleRounds = 0;
                        delay = 100;
                        continue;
                    }
                    // A long pass from the beginning that settles at the tail is
                    // not an empty/stale view. Allow lazy rows to arrive, but do
                    // not download and traverse the entire list a second time.
                    if (checkedStart && (advances >= 8 || markers >= 48))
                    {
                        if (idleRounds >= 6) break;
                        continue;
                    }
                    if (searchingFromCurrent && checkedStart && idleRounds >= 4
                        && RetryLookup("stale")) continue;
                    if (idleRounds >= 5 && !RetryLookup("miss")) break;
                }
                if (state is "no-tab" or "not-favorites" or "unreadable" or "no-links")
                {
                    if (!blankClock.IsRunning)
                    {
                        blankClock.Start();
                        Metrics.Write("lookup " + state);
                        ReportPlayer(new("opening", track.Title, "正在载入收藏音乐…", Duration: track.DurationSeconds));
                    }
                    if (blankClock.ElapsedMilliseconds >= (searchingFromCurrent ? 1450 : 3600) && RetryLookup("blank"))
                    {
                        blankClock.Reset();
                        continue;
                    }
                    if (blankClock.ElapsedMilliseconds > 1000) delay = reloaded ? 500 : 300;
                }
            }
            if (!closed && playbackSearch == job) ReportPlayer(new("failed", track.Title, "当前抖音页面没有匹配的歌曲，本地收藏已保留。请确认仍在「收藏 → 音乐」中。"));
        }
        catch (OperationCanceledException)
        {
            if (playbackSearch == job && !closed) ReportPlayer(new("failed", track.Title, "查找歌曲超时，请检查网络或重新同步后再试。"));
        }
        catch { if (playbackSearch == job && !closed) ReportPlayer(new("failed", track.Title, "未能启动在线音源，请稍后重试。")); }
        finally
        {
            if (playbackSearch == job) playbackSearch = null;
        }
    }

    private void StartLoginWatch(bool background = false)
    {
        if (closed || !MusicMode || (!background && !IsPageShown) || IsSyncActive || playbackSearch is not null || browser.CoreWebView2 is null) return;
        if (loginWatch is not null)
        {
            if (background || !loginWatchInBackground) return;
            StopLoginWatch();
        }
        loginWatchInBackground = background;
        loginWatch = new CancellationTokenSource(background ? TimeSpan.FromSeconds(18) : TimeSpan.FromMinutes(3));
        _ = WatchLoginAsync(loginWatch, background);
    }

    private void StopLoginWatch()
    {
        var job = loginWatch;
        loginWatch = null;
        job?.Cancel();
    }

    // Use only the existing view. A rendered, growing list can load another
    // page while idle. Never start a sync or play anything during warmup.
    private async Task WarmRowsAsync(CoreWebView2 core, CancellationToken token)
    {
        if (WarmTarget == 0) return;
        var clock = Stopwatch.StartNew();
        int peak = 0, stalls = 0;
        while (clock.ElapsedMilliseconds < 11000 && stalls < 7)
        {
            await Task.Delay(stalls < 2 ? 240 : 420, token);
            if (closed || IsPageShown || IsSyncActive || playerMusic is not null || refreshPending ||
                WarmTarget == 0 || !IsProfilePage(core.Source) || core.IsDocumentPlayingAudio) return;
            var memory = GC.GetGCMemoryInfo();
            if (memory.HighMemoryLoadThresholdBytes > 0 &&
                memory.MemoryLoadBytes + 512L * 1024 * 1024 >= memory.HighMemoryLoadThresholdBytes) return;
            var args = JsonSerializer.Serialize(new { warmRows = WarmTarget });
            var raw = await core.ExecuteScriptAsync(InvokeReader(args)).WaitAsync(TimeSpan.FromSeconds(2), token);
            token.ThrowIfCancellationRequested();
            using var doc = JsonDocument.Parse(raw);
            var value = doc.RootElement;
            if (value.ValueKind != JsonValueKind.Object || ReadText(value, "status") != "warm-rows" ||
                !value.TryGetProperty("count", out var field) || !field.TryGetInt32(out var count)) return;
            stalls = count > peak ? 0 : stalls + 1;
            peak = Math.Max(peak, count);
            if (peak >= WarmTarget) break;
        }
        Metrics.Write($"warm rows={peak}");
    }

    private async Task WarmMusicTabAsync(CoreWebView2 core, CancellationToken token)
    {
        var elapsed = Stopwatch.StartNew();
        long nextClick = 0;
        int attempts = 0;
        while (!closed && !IsPageShown && !IsSyncActive && playerMusic is null && elapsed.ElapsedMilliseconds < 6500)
        {
            token.ThrowIfCancellationRequested();
            if (!IsProfilePage(core.Source) || refreshPending) return;
            var args = JsonSerializer.Serialize(new { warmOnly = true, allowOpen = attempts < 3 && elapsed.ElapsedMilliseconds >= nextClick });
            var raw = await core.ExecuteScriptAsync(InvokeReader(args)).WaitAsync(TimeSpan.FromSeconds(2), token);
            token.ThrowIfCancellationRequested();
            using var result = JsonDocument.Parse(raw);
            if (result.RootElement.ValueKind != JsonValueKind.Object) return;
            switch (ReadText(result.RootElement, "status"))
            {
                case "music-tab":
                    Metrics.Write("warm music-tab");
                    await WarmRowsAsync(core, token);
                    return;
                case "opening":
                    attempts++;
                    nextClick = elapsed.ElapsedMilliseconds + 1100;
                    Metrics.Write("warm opening");
                    break;
                case "no-tab" or "not-favorites" or "unreadable": break;
                default: return;
            }
            await Task.Delay(300, token);
        }
    }

    private async Task WatchLoginAsync(CancellationTokenSource job, bool background)
    {
        var token = job.Token;
        try
        {
            var script = InvokeReader("{inspectOnly:true}");
            string? previous = null;
            while (!closed && (background || IsPageShown) && !IsSyncActive)
            {
                await Task.Delay(LoginPause, token);
                var core = browser.CoreWebView2;
                if (!IsFirstPartyPage(core.Source)) continue;
                var raw = await core.ExecuteScriptAsync(script).WaitAsync(TimeSpan.FromSeconds(10), token);
                token.ThrowIfCancellationRequested();
                using var doc = JsonDocument.Parse(raw);
                var result = doc.RootElement;
                var state = result.ValueKind == JsonValueKind.Object && result.TryGetProperty("status", out var code) ? code.GetString() : null;
                if (state is not ("signed-in" or "needs-login" or "verification") || previous == state) continue;
                previous = state;
                reportLogin(state);
                if (background)
                {
                    if (state == "signed-in" && !smokeFixture)
                    {
                        try { await WarmMusicTabAsync(core, token); }
                        catch (Exception) { /* Optional: never invalidate an already verified login. */ }
                    }
                    return;
                }
                status.Text = state switch
                {
                    "signed-in" => "已核验当前抖音会话。点击「返回收藏库」后，再点击「同步收藏音乐」。",
                    "verification" => "请按抖音页面提示完成验证。",
                    _ => "请在抖音页面登录。登录本身不会启动同步。"
                };
            }
        }
        catch (OperationCanceledException) { if (background && loginWatch == job && !closed) reportLogin("unconfirmed"); }
        catch { if (background && loginWatch == job && !closed) reportLogin("unconfirmed"); }
        finally
        {
            if (loginWatch == job) loginWatch = null;
            job.Dispose();
        }
    }

    internal void StartMusicSync(bool navigateIfNeeded = true)
    {
        if (!MusicMode || musicSync is not null || closed) return;
        CancelPreparation();
        if (browser.CoreWebView2 is null) { startWhenReady = true; return; }
        if (playerState.Phase is "opening" or "playing" or "paused" or "buffering" or "unconfirmed") StopPlaybackForSync();
        ReturnToLibrary();
        StopLoginWatch();
        musicSync = new CancellationTokenSource();
        musicRunId = Guid.NewGuid().ToString("N");
        musicRead = 0;
        // A retained tab can contain yesterday's list. Reload the first-party
        // profile on each manual sync, never a saved DOM snapshot or a private URL.
        if (navigateIfNeeded && !smokeFixture && !refreshPending)
        {
            refreshPending = true;
            browser.CoreWebView2.Navigate(favorites);
        }
        ReportMusic("waiting", "正在核验抖音会话和收藏音乐入口。");
        _ = RunMusicAsync(musicSync);
    }

    internal void StopMusicSync()
    {
        if (musicSync is not { IsCancellationRequested: false } job || closed) return;
        ReportMusic("stopping", "正在停止，已保存的歌曲不会丢失。");
        job.Cancel();
    }

    private void ReportMusic(string phase, string message, string? reason = null)
    {
        if (closed) return;
        var report = new MusicProgress(musicRunId, phase, message, musicRead, reason);
        if (report == lastReport) return;
        lastReport = report;
        status.Text = message;
        reportToLibrary(report);
    }

    private static string? ReadText(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static TrackCover ReadCover(JsonElement element)
    {
        static string? CoverUrl(JsonElement item, string key) => ReadText(item, key) is { Length: > 0 and <= 4096 } url ? url : null;
        return new TrackCover(CoverUrl(element, "coverUrl"), CoverUrl(element, "coverFallbackUrl"),
            element.TryGetProperty("coverWidth", out var width) && width.ValueKind == JsonValueKind.Number &&
            width.TryGetInt32(out var pixels) && pixels is > 0 and <= 4096 ? pixels : 0);
    }

    private static bool TryMusicRecord(JsonElement item, out string key, out JsonElement record)
    {
        key = "";
        record = default;
        if (item.ValueKind != JsonValueKind.Object || ReadText(item, "kind") != "music") return false;
        if (ReadText(item, "id") is string id && Regex.IsMatch(id, @"^[0-9]{1,30}$"))
        {
            key = id;
            record = item;
            return true;
        }
        if (ReadText(item, "identity") != "visible-card" ||
            !item.TryGetProperty("durationSeconds", out var time) || time.ValueKind != JsonValueKind.Number ||
            !time.TryGetInt32(out var durationSeconds) || durationSeconds is <= 0 or > 359_999) return false;

        static string Canonical(string? value) => Regex.Replace((value ?? "").Replace("\u200b", "").Replace("\ufeff", ""), @"\s+", " ").Trim().Normalize(NormalizationForm.FormC);
        try
        {
            var title = Canonical(ReadText(item, "title"));
            var author = Canonical(ReadText(item, "author"));
            if (title.Length is 0 or > 300 || author.Length is 0 or > 150) return false;
            var material = JsonSerializer.SerializeToUtf8Bytes(new { title, author, durationSeconds });
            key = "card:" + Convert.ToHexString(SHA256.HashData(material)).ToLowerInvariant();
            var cover = ReadCover(item);
            record = JsonSerializer.SerializeToElement(new { id = key, kind = "music", identity = "visible-card", title, author,
                durationSeconds, coverUrl = cover.Url, coverFallbackUrl = cover.Fallback, coverWidth = cover.Width });
            return true;
        }
        catch (ArgumentException) { return false; }
    }

    private async Task RunMusicAsync(CancellationTokenSource job)
    {
        var token = job.Token;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var clock = Stopwatch.StartNew();
        var openedFavorites = false;
        var musicAttempts = 0;
        var primed = false;
        var signedIn = false;
        var ready = false;
        var noTabSteps = 0;
        var stalled = 0;
        try
        {
            // Back off on loading screens and at the end, not between already
            // rendered batches. Keep a hard limit for pages that never settle.
            var delay = 100;
            while (clock.Elapsed < TimeSpan.FromMinutes(15))
            {
                await Task.Delay(delay, token);
                delay = Math.Min(1_800, 450 + noTabSteps * 180);
                var core = browser.CoreWebView2;
                if (refreshPending)
                {
                    if (++noTabSteps >= 20) { ReportMusic("failed", "抖音页面加载超时，请稍后重试。", "PAGE_LOAD_FAILED"); return; }
                    continue;
                }
                var source = core.Source;
                if (!IsFirstPartyPage(source))
                {
                    if (++noTabSteps >= 12) { ReportMusic("failed", "抖音网页未加载到可检查的页面。", "PAGE_NOT_READY"); return; }
                    continue;
                }
                string options = JsonSerializer.Serialize(new { runId = musicRunId, allowFavorites = !openedFavorites, allowOpen = !ready && musicAttempts < 4,
                    prime = !primed && !ready, rewind = !ready, advance = ready });
                var raw = await core.ExecuteScriptAsync(InvokeReader(options))
                    .WaitAsync(TimeSpan.FromSeconds(10), token);
                token.ThrowIfCancellationRequested();
                if (closed || !IsFirstPartyPage(core.Source)) continue;
                if (raw.Length > 8 * 1024 * 1024) throw new InvalidDataException("Unexpectedly large music metadata.");
                using var document = JsonDocument.Parse(raw);
                var result = document.RootElement;
                var state = result.ValueKind == JsonValueKind.Object && result.TryGetProperty("status", out var code) ? code.GetString() : null;
                if (state != "ready") Metrics.Write("reader " + (state is "opening" or "no-tab" or "unreadable" or "no-links" or "wrong-page" or "not-favorites" or "rewound" ? state : "waiting"));
                if (state == "rewound") { delay = 240; noTabSteps = 0; continue; }
                if (state == "opening-favorites") { openedFavorites = true; noTabSteps = 0; ReportMusic("waiting", "正在打开个人收藏页…"); continue; }
                if (state == "opening") { musicAttempts++; delay = 1_250; noTabSteps = 0; ReportMusic("waiting", "正在打开收藏里的音乐列表…"); continue; }
                if (state == "priming") { primed = true; noTabSteps = 0; ReportMusic("waiting", "正在等待音乐卡片加载…"); continue; }
                if (core.Source != source) continue;
                if (state == "verification") { reportLogin("verification"); ReportMusic("attention", "抖音要求验证或暂时限制访问，已停止同步。点击「查看抖音页面」处理后再同步。", "VERIFICATION_REQUIRED"); return; }
                if (state == "needs-login") { reportLogin("needs-login"); ReportMusic("attention", "当前会话需要登录。点击「登录抖音」，登录并返回后再点击同步。", "LOGIN_REQUIRED"); return; }
                if (!signedIn && (state is "ready" or "empty" || result.ValueKind == JsonValueKind.Object && result.TryGetProperty("sessionConfirmed", out var verified) && verified.ValueKind == JsonValueKind.True))
                {
                    signedIn = true;
                    reportLogin("signed-in");
                }
                if (state == "empty")
                {
                    ReportMusic("complete", seen.Count == 0 ? "抖音音乐收藏页显示暂无音乐。" : "页面不再加载歌曲，已保留本次读取的结果。");
                    return;
                }
                if (state != "ready")
                {
                    if (++noTabSteps >= 16)
                    {
                        var (message, reason) = state switch
                        {
                            _ when navigationFailed && state is null => ("抖音网页加载失败，检查网络后重试。", "PAGE_LOAD_FAILED"),
                            "wrong-page" => ("未能确认当前页面是自己的抖音主页。可打开抖音页面检查。", "OWN_PROFILE_NOT_CONFIRMED"),
                            "not-favorites" => ("已打开主页，但没有进入收藏页。请手动打开自己的「收藏」后重试。", "FAVORITES_PAGE_NOT_FOUND"),
                            "no-tab" => ("收藏页没有可识别的「音乐」入口。请查看抖音页面确认该分类是否可用。", "MUSIC_TAB_NOT_FOUND"),
                            "unreadable" => ("检测到音乐入口，但无法确认当前音乐列表的结构。", "MUSIC_LAYOUT_UNRECOGNIZED"),
                            "no-links" => ("音乐列表已打开，但没有识别到完整的歌曲卡片、链接或编号，这不等于零首收藏。", "MUSIC_ROWS_UNRECOGNIZED"),
                            _ => ("抖音页面未返回可用状态。可查看页面后重试。", "PAGE_STATE_UNAVAILABLE")
                        };
                        if (state == "no-links" && result.TryGetProperty("durationMarkers", out var markers) && markers.ValueKind == JsonValueKind.Number &&
                            markers.TryGetInt32(out var count) && count >= 0)
                        {
                            message += $"页面检测到 {count} 个时长标记。";
                            if (result.TryGetProperty("narrowMarkers", out var narrow) && narrow.ValueKind == JsonValueKind.Number &&
                                narrow.TryGetInt32(out var inside) && inside >= 0 && inside <= count && inside != count)
                                message += $"其中 {inside} 个在原始网页标签区。";
                            if (result.TryGetProperty("scannedAfterCategory", out var expanded) && expanded.ValueKind == JsonValueKind.True)
                                message += "已检查音乐分类下方的实际内容区域。";
                        }
                        if (seen.Count != 0) message += "本次已读取的结果仍会保留。";
                        ReportMusic("attention", message, reason);
                        return;
                    }
                    continue;
                }
                noTabSteps = 0;
                ready = true;
                var fresh = new List<JsonElement>();
                if (result.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array)
                {
                    if (items.GetArrayLength() > 256) throw new InvalidDataException("Unexpected sync batch.");
                    foreach (var item in items.EnumerateArray())
                    {
                        if (TryMusicRecord(item, out var key, out var record) && seen.Add(key)) fresh.Add(record);
                    }
                }
                if (fresh.Count != 0)
                {
                    musicRead = seen.Count;
                    deliver(JsonSerializer.SerializeToElement(fresh), musicRunId);
                }
                ReportMusic("running", "正在后台读取收藏音乐，无需一直打开抖音页面。");
                var moved = result.TryGetProperty("moved", out var move) && move.ValueKind == JsonValueKind.True;
                var more = result.TryGetProperty("more", out var pending) && pending.ValueKind == JsonValueKind.True;
                stalled = fresh.Count > 0 || moved || more ? 0 : stalled + 1;
                delay = more ? 30 : moved ? 230 : stalled switch { 0 => 150, 1 => 350, 2 => 550, 3 => 850, _ => 1_350 };
                var loading = result.TryGetProperty("loading", out var busyIndicator) && busyIndicator.ValueKind == JsonValueKind.True;
                if (loading && stalled >= 15)
                {
                    ReportMusic("attention", "页面仍在加载，已有收藏已保留，请稍后重试。", "MUSIC_LOADING_TIMEOUT");
                    return;
                }
                if (!loading && stalled >= 6) { ReportMusic("complete", "网页暂未加载更多歌曲，本次读取已结束。已有收藏不会被删除。"); return; }
            }
            ReportMusic("attention", "本次同步达到时限，已保留目前的结果。可以重新同步。", "SYNC_TIME_LIMIT");
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { ReportMusic("stopped", "同步已停止，已保存的歌曲仍保留在本机。"); }
        catch { if (!token.IsCancellationRequested) ReportMusic("failed", "同步中断。可查看抖音页面确认列表是否已加载，再重新同步。", "PAGE_READ_FAILED"); }
        finally
        {
            musicSync = null;
            job.Dispose();
            if (!closed) _ = ReleaseReaderAsync(musicRunId);
        }
    }

    private async Task ReleaseReaderAsync(string runId)
    {
        try
        {
            if (browser.CoreWebView2 is { } core && IsFirstPartyPage(core.Source))
                await core.ExecuteScriptAsync(InvokeReader(JsonSerializer.Serialize(new { release = runId })));
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException) { }
    }

    private static bool CanCapture(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri) && IsDouyin(uri)
        && uri.AbsolutePath.TrimEnd('/') == "/user/self"
        && uri.Query.TrimStart('?').Split('&').Contains("showTab=favorite_collection", StringComparer.Ordinal);

    private async Task CaptureAsync()
    {
        var core = browser.CoreWebView2;
        if (busy || core is null || !CanCapture(core.Source))
        {
            status.Text = "请先打开自己的抖音收藏页，再读取作品。";
            return;
        }
        busy = true; capture.IsEnabled = false;
        try
        {
            var script = Assets.Text("douyin-page.js").Replace("export function readFavoritesPage", "function readFavoritesPage", StringComparison.Ordinal);
            var raw = await core.ExecuteScriptAsync("(() => {\n" + script + "\nreturn readFavoritesPage();\n})()");
            if (closed || !CanCapture(core.Source)) return;
            if (raw.Length > 16 * 1024 * 1024) throw new InvalidDataException("Read result is too large.");
            using var document = JsonDocument.Parse(raw);
            var result = document.RootElement;
            if (result.TryGetProperty("status", out var state) && state.GetString() == "ok"
                && result.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array && items.GetArrayLength() is > 0 and <= 5_000)
            {
                deliver(items, null);
                status.Text = $"已读取 {items.GetArrayLength()} 件作品，点击「返回收藏库」即可查看。向下滚动可继续读取。";
            }
            else status.Text = state.ValueKind == JsonValueKind.String && state.GetString() == "needs-user"
                ? "请先在此页面完成登录或验证，再读取作品。"
                : "未找到作品链接。请等收藏列表加载后重试。";
        }
        catch { if (!closed) status.Text = "无法读取当前页面，请等页面加载完成后重试。"; }
        finally { busy = false; if (!closed) capture.IsEnabled = true; }
    }
}

internal static class Assets
{
    private static Stream Open(string name) => Assembly.GetExecutingAssembly().GetManifestResourceStream("Dousic.Web." + name)
        ?? throw new FileNotFoundException("Missing embedded application asset", name);

    internal static string Text(string name)
    {
        using var reader = new StreamReader(Open(name));
        return reader.ReadToEnd();
    }

    internal static string Materialize(string root)
    {
        var names = new[] { "index.html", "styles.css", "library.js", "library-model.js", "music-queue.js", "music-viewport.js", "storage.js" };
        var stamp = Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(string.Join('\0', names.Select(Text)))))[..16];
        var dir = Path.Combine(root, "ui", stamp);
        Directory.CreateDirectory(dir);
        foreach (var name in names)
        {
            var target = Path.Combine(dir, name);
            // A matching resource is immutable. Do not rewrite identical assets
            // while another instance or an antivirus scanner may have them open.
            if (File.Exists(target))
            {
                using var original = Open(name);
                using var current = File.OpenRead(target);
                if (current.Length == original.Length &&
                    SHA256.HashData(current).AsSpan().SequenceEqual(SHA256.HashData(original))) continue;
            }
            var stage = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var output = File.Create(stage)) using (var input = Open(name)) input.CopyTo(output);
                File.Move(stage, target, true);
            }
            finally { File.Delete(stage); }
        }
        return dir;
    }
}
