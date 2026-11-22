// The window's buttons: each hands its row to the model (Model.cs) and nothing else.
using Avalonia.Controls;
using Avalonia.Interactivity;

namespace Umitoo.Manager;

public partial class MainWindow : Window
{
    public MainWindow() => InitializeComponent();

    private ManagerModel Model => (ManagerModel)DataContext!;
    private static T? Row<T>(object? sender) where T : class => (sender as Control)?.DataContext as T;

    private async void PlayModded(object? sender, RoutedEventArgs e) => await Model.PlayAsync(modded: true);
    private async void PlayPlain(object? sender, RoutedEventArgs e) => await Model.PlayAsync(modded: false);
    private async void Refresh(object? sender, RoutedEventArgs e) => await Model.RefreshAsync();
    private async void UpdateAll(object? sender, RoutedEventArgs e) => await Model.UpdateAllAsync();
    private async void LookUp(object? sender, RoutedEventArgs e) => await Model.LookUpAsync();
    private async void ConfirmPending(object? sender, RoutedEventArgs e) => await Model.ConfirmPendingAsync();
    private void CancelPending(object? sender, RoutedEventArgs e) => Model.CancelPending();
    private async void ConfirmStart(object? sender, RoutedEventArgs e) => await Model.PlayAsync(modded: true, confirmed: true);
    private void CancelStart(object? sender, RoutedEventArgs e) => Model.CancelStart();
    private async void SwitchCrashedOff(object? sender, RoutedEventArgs e) => await Model.SwitchCrashedOffAsync();
    private void DismissCrash(object? sender, RoutedEventArgs e) => Model.DismissCrash();
    private async void BackUpNow(object? sender, RoutedEventArgs e) => await Model.BackUpNowAsync();
    private async void ConfirmRestore(object? sender, RoutedEventArgs e) => await Model.ConfirmRestoreAsync();
    private void CancelRestore(object? sender, RoutedEventArgs e) => Model.CancelRestore();
    private async void CreateProfile(object? sender, RoutedEventArgs e) => await Model.CreateProfileAsync();

    private async void UpdateManager(object? sender, RoutedEventArgs e) => await Model.UpdateManagerAsync();
    private void OpenSource(object? sender, RoutedEventArgs e) => Model.OpenSource();
    private void AskUninstall(object? sender, RoutedEventArgs e) => Model.AskUninstall();
    private void CancelUninstall(object? sender, RoutedEventArgs e) => Model.CancelUninstall();
    private async void ConfirmUninstall(object? sender, RoutedEventArgs e) => await Model.ConfirmUninstallAsync();
    private async void MakeMod(object? sender, RoutedEventArgs e) => await Model.MakeModAsync();

    private async void RetryHost(object? sender, RoutedEventArgs e)
    {
        if (Row<BadHostRow>(sender) is { } row) await Model.RetryHostAsync(row);
    }

    private async void BuildMade(object? sender, RoutedEventArgs e)
    {
        if (Row<MadeRow>(sender) is { } row) await Model.BuildModAsync(row);
    }

    private void OpenMade(object? sender, RoutedEventArgs e)
    {
        if (Row<MadeRow>(sender) is { } row) Model.OpenMade(row);
    }

    private void Restore(object? sender, RoutedEventArgs e)
    {
        if (Row<BackupRow>(sender) is { } row) Model.AskRestore(row);
    }

    private async void SwitchProfile(object? sender, RoutedEventArgs e)
    {
        if (Row<ProfileRow>(sender) is { } row) await Model.SwitchProfileAsync(row);
    }

    private async void RemoveProfile(object? sender, RoutedEventArgs e)
    {
        if (Row<ProfileRow>(sender) is { } row) await Model.RemoveProfileAsync(row);
    }

    private async void Toggle(object? sender, RoutedEventArgs e)
    {
        if (Row<InstalledRow>(sender) is { } row && sender is ToggleSwitch toggle) await Model.SetEnabledAsync(row, toggle.IsChecked == true);
    }

    private async void Update(object? sender, RoutedEventArgs e)
    {
        if (Row<InstalledRow>(sender)?.Update is { } update) await Model.InstallAsync(update);
    }

    private async void Remove(object? sender, RoutedEventArgs e)
    {
        if (Row<InstalledRow>(sender) is { } row) await Model.RemoveAsync(row);
    }

    private async void Install(object? sender, RoutedEventArgs e)
    {
        if (Row<BrowseRow>(sender) is { } row) await Model.InstallAsync(row.Mod);
    }
}
