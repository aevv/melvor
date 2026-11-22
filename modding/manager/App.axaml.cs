using System;
using Avalonia;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Markup.Xaml;

namespace Umitoo.Manager;

public partial class App : Application
{
    /// <summary>What the window is of: the real store and registry, unless a check puts its own here first.</summary>
    internal static Func<ManagerModel> MakeModel { get; set; } = () =>
    {
        GameInstall? game = GameInstall.Find();
        return new ManagerModel(new ModStore(), new RegistryClient(), game, HostFiles.Find(),
            seams: new ManagerSeams(InstallHome: ManagerUpdate.InstallHome(), RuntimeId: ManagerUpdate.RuntimeId));
    };

    public override void Initialize() => AvaloniaXamlLoader.Load(this);

    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime desktop)
        {
            ManagerModel model = MakeModel();
            var window = new MainWindow { DataContext = model };
            desktop.MainWindow = window;
            model.Quit += window.Close;
            window.Opened += async (_, _) =>
            {
                // first, and not after the registry has answered: an update waits on this
                string? undone = model.FinishUpdate();
                await model.RefreshAsync();
                if (undone != null) model.SayError(undone);
            };
        }
        base.OnFrameworkInitializationCompleted();
    }
}
