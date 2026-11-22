// What `umitoo new` and the manager's "make a mod" write: a mod project that builds with nothing but the .NET SDK,
// the game and the host installed. Nothing of the game is copied into it or into the
// built mod: the project compiles against the author's own copy of the game's
// assemblies where Steam put them, and against the host's.
//
// The two paths it needs (GameData, UmitooHost) are not written into the project. They
// are found (core/GameInstall.cs, and the host beside the program) and written to
// umitoo.local.props beside it, which git ignores, so the same project builds on
// anyone's machine and in an editor.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Umitoo;

public sealed class TemplateException(string message) : Exception(message);

public static class Template
{
    public const string LocalProps = "umitoo.local.props";

    /// <summary>"aevv.my-mod" -> "My Mod": the name a new mod starts with.</summary>
    public static string DisplayName(string id) =>
        string.Join(' ', id.Split('.').Last().Split('-').Where(p => p != "").Select(p => char.ToUpperInvariant(p[0]) + p[1..]));

    /// <summary>
    /// Writes a new mod project into a directory that is empty or not there. loader: the
    /// host's loader directory, which the project compiles against. Without the game the
    /// project is written with no `game` range and no paths. Throws TemplateException.
    /// </summary>
    public static void Create(string id, string directory, GameInstall? game, string loader)
    {
        // the manifest reader's own rules decide whether the id is one
        try
        {
            Umitoo.Manifest.Parse($$"""{ "schema": 1, "id": {{System.Text.Json.JsonSerializer.Serialize(id)}}, "version": "0.1.0" }""", ".");
        }
        catch (ManifestException)
        {
            throw new TemplateException($"'{id}' is not a mod id: it must be owner.name in a-z, 0-9 and '-'");
        }
        try
        {
            if (File.Exists(directory) || (Directory.Exists(directory) && Directory.EnumerateFileSystemEntries(directory).Any()))
                throw new TemplateException($"{directory} is not empty");
            string host = $"{LoadPlan.HostVersion.Major}.{LoadPlan.HostVersion.Minor}";
            Directory.CreateDirectory(directory);
            foreach ((string name, string text) in Files(id, DisplayName(id), id.Split('.')[0], game?.Build?.Major.ToString(), host))
                File.WriteAllText(Path.Combine(directory, name), text);
            if (game != null) WriteProps(directory, game, loader);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new TemplateException(e.Message);
        }
    }

    /// <summary>Writes where the game and the host are on this machine beside a project, when that changed.</summary>
    public static void WriteProps(string directory, GameInstall game, string loader)
    {
        string path = Path.Combine(directory, LocalProps);
        string text = Props(game.DataDirectory, loader);
        if (!File.Exists(path) || File.ReadAllText(path) != text) File.WriteAllText(path, text);
    }

    /// <summary>"my-mod" -> "MyMod": the assembly and namespace for an id's name half.</summary>
    public static string CodeName(string id)
    {
        string name = string.Concat(id.Split('.')[1].Split('-').Where(p => p != "").Select(p => char.ToUpperInvariant(p[0]) + p[1..]));
        return char.IsDigit(name[0]) ? "Mod" + name : name;
    }

    public static Dictionary<string, string> Files(string id, string displayName, string author, string? gameBuild, string hostVersion)
    {
        string code = CodeName(id);
        return new Dictionary<string, string>
        {
            [code + ".csproj"] = Project,
            ["Mod.cs"] = Source.Replace("__CODE__", code).Replace("__NAME__", displayName),
            ["mod.json"] = Manifest.Replace("__ID__", id).Replace("__NAME__", displayName).Replace("__AUTHOR__", author)
                .Replace("__CODE__", code).Replace("__HOST__", hostVersion)
                .Replace("__GAME__", gameBuild == null ? "" : $"  \"game\": \"{gameBuild}\",\n"),
            [".gitignore"] = "bin/\nobj/\n*.key\n" + LocalProps + "\n",
        };
    }

    public static string Props(string gameData, string host) => $"""
        <Project>
          <!-- Written by umitoo: where the game and the mod host are on this machine. Not for git. -->
          <PropertyGroup>
            <GameData>{System.Security.SecurityElement.Escape(gameData)}</GameData>
            <UmitooHost>{System.Security.SecurityElement.Escape(host)}</UmitooHost>
          </PropertyGroup>
        </Project>

        """;

    private const string Project = """
        <Project Sdk="Microsoft.NET.Sdk">
          <Import Project="umitoo.local.props" Condition="Exists('umitoo.local.props')" />
          <PropertyGroup>
            <TargetFramework>net10.0</TargetFramework>
            <Nullable>enable</Nullable>
            <EnableDynamicLoading>true</EnableDynamicLoading>
            <!-- the built mod is this project's dll and mod.json, nothing else -->
            <GenerateDependencyFile>false</GenerateDependencyFile>
            <GenerateRuntimeConfigurationFiles>false</GenerateRuntimeConfigurationFiles>
            <DebugType>embedded</DebugType>
            <!-- the same source gives the same dll on any machine -->
            <Deterministic>true</Deterministic>
            <PathMap>$(MSBuildProjectDirectory)=/_/</PathMap>
          </PropertyGroup>
          <Target Name="UmitooPaths" BeforeTargets="ResolveAssemblyReferences" Condition="'$(GameData)' == '' Or '$(UmitooHost)' == ''">
            <Error Text="The game or the mod host was not found. Build with `umitoo build`, which finds them and writes umitoo.local.props." />
          </Target>
          <!-- the game's and the host's own copies are used when the mod runs: none is copied into it -->
          <ItemGroup>
            <Reference Include="GodotSharp"><HintPath>$(GameData)/GodotSharp.dll</HintPath><Private>false</Private></Reference>
            <Reference Include="GamesByMalcs.Melvor2"><HintPath>$(GameData)/GamesByMalcs.Melvor2.dll</HintPath><Private>false</Private></Reference>
            <Reference Include="Umitoo.Api"><HintPath>$(UmitooHost)/Umitoo.Api.dll</HintPath><Private>false</Private></Reference>
            <Reference Include="Umitoo.Core"><HintPath>$(UmitooHost)/Umitoo.Core.dll</HintPath><Private>false</Private></Reference>
            <Reference Include="0Harmony"><HintPath>$(UmitooHost)/0Harmony.dll</HintPath><Private>false</Private></Reference>
          </ItemGroup>
          <ItemGroup>
            <None Include="mod.json" CopyToOutputDirectory="PreserveNewest" />
          </ItemGroup>
        </Project>

        """;

    private const string Manifest = """
        {
          "schema": 1,
          "id": "__ID__",
          "name": "__NAME__",
          "version": "0.1.0",
          "author": "__AUTHOR__",
          "description": "",
          "host": ">=__HOST__",
        __GAME__  "assembly": "__CODE__.dll"
        }

        """;

    private const string Source = """
        using Godot;
        using Umitoo;

        namespace __CODE__;

        // The host makes one of these and calls the phases it overrides, each once.
        public sealed class __CODE__Mod : Mod
        {
            private readonly Setting<bool> _greeting;

            public __CODE__Mod()
            {
                // Settings show on the Mods page of the game's settings and are remembered.
                _greeting = Settings.Toggle("greeting", "Say hello", "Shows a line at the top of the screen.", initial: true);
            }

            // Load(): the game's code is loaded and none of it has run. No Godot calls yet.
            // The place for Harmony patches:  Harmony.PatchAll(typeof(__CODE__Mod).Assembly);

            // Init(): the engine is up and no scene exists yet.

            // Ready(): the scene tree is up, with the game's main scene in it.
            public override void Ready()
            {
                Log.Info("ready");

                var layer = new CanvasLayer { Layer = 100 };
                var label = new Label { Text = "hello from __NAME__", Position = new Vector2(12, 48), Visible = _greeting.Value };
                layer.AddChild(label);
                ((SceneTree)Engine.GetMainLoop()).Root.AddChild(layer);
                _greeting.Changed += on => label.Visible = on;
            }
        }

        """;
}
