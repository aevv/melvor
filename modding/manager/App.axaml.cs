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
        return new ManagerModel(new ModStore(), new RegistryClient(), game, HostFiles.Find());
    };

    public override void Initialize() => AvaloniaXamlLoader.Load(this);

    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime desktop)
        {
            var window = new MainWindow { DataContext = MakeModel() };
            desktop.MainWindow = window;
            window.Opened += async (_, _) => await ((ManagerModel)window.DataContext!).RefreshAsync();
        }
        base.OnFrameworkInitializationCompleted();
    }
}
