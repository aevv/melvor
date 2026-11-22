// Runs the game's own BankConfiguration code: "make" prints a long string for a sample
// configuration, "check" reads long strings from stdin (one per line) and reports whether
// the game parses each, re-serialised as JSON.
using System;
using System.Text.Json;
using GamesByMalcs.Melvor2.Entities.Bank;

if (args[0] == "make")
{
    var c = new BankConfiguration { DisplayName = "Skilling <b>&é", AutoSort = true, AutomaticItemPlaceholder = false, ItemSortingType = ItemSortingType.Custom };
    c.BankTabsInOrder.Add(new BankConfiguration.BankTab { Label = "Main" });
    var logs = new BankConfiguration.BankTab { Label = "Logs" };
    logs.Affinities.Add(new BankConfiguration.Affinity { TagId = "MelvorBase:Woodcutting", Products = true, Ingredients = false });
    logs.Affinities.Add(new BankConfiguration.Affinity { TagId = "MelvorBase:Firemaking", Products = false, Ingredients = true });
    c.BankTabsInOrder.Add(logs);
    c.ItemsInOrder.Add(new BankConfiguration.BankItem { Id = "MelvorBase:CopperBar", BankTabIndex = 0, IsPlaceholder = true, IsLocked = false });
    c.ItemsInOrder.Add(new BankConfiguration.BankItem { Id = "MelvorBase:NormalLog", BankTabIndex = 1, IsPlaceholder = false, IsLocked = true });
    c.ItemsInOrder.Add(new BankConfiguration.BankItem { Id = "MelvorBase:OakLog", BankTabIndex = 1 });
    c.ItemsInOrder.Add(new BankConfiguration.BankItem { Id = "MelvorBase:NotARealItem", BankTabIndex = 0 });
    Console.WriteLine(c.ToBase64String());
    return;
}
string? line;
while ((line = Console.ReadLine()) != null)
{
    if (BankConfiguration.TryParseBase64String(line, out var cfg))
        Console.WriteLine("ok " + JsonSerializer.Serialize(cfg, BankConfigurationSerializerContext.Default.BankConfiguration));
    else Console.WriteLine("rejected");
}
