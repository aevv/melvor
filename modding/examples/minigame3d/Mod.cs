// The published mod is https://github.com/aevv/melvor-minigame3d (the registry's release is built
// from there); this is the copy kept beside the host as an example.
//
// Example mod: a 3D "click the cube" minigame in its own window, opened from a button
// added over the game's interface. Nothing here is in the game or the engine build:
// the 3D renderer, physics picking and windows are all stock Godot.
using System;
using Godot;
using Umitoo;

namespace Minigame3D;

public sealed class Minigame3DMod : Mod
{
    public override void Ready()
    {
        var tree = (SceneTree)Engine.GetMainLoop();

        var layer = new CanvasLayer { Layer = 100, Name = "Minigame3DButton" };
        var button = new Button { Text = "3d minigame", Position = new Vector2(12, 12) };
        layer.AddChild(button);
        tree.Root.AddChild(layer);

        Window? window = null;
        button.Pressed += () =>
        {
            if (window != null && GodotObject.IsInstanceValid(window)) { window.GrabFocus(); return; }
            window = BuildWindow();
            tree.Root.AddChild(window);
            window.PopupCentered();
        };
    }

    private static Window BuildWindow()
    {
        var window = new Window
        {
            Title = "click the cube",
            Size = new Vector2I(900, 600),
            OwnWorld3D = true,
            PhysicsObjectPicking = true,
        };
        window.CloseRequested += window.QueueFree;

        var environment = new Godot.Environment
        {
            BackgroundMode = Godot.Environment.BGMode.Color,
            BackgroundColor = new Color("1a1b26"),
            AmbientLightSource = Godot.Environment.AmbientSource.Color,
            AmbientLightColor = new Color("7aa2f7"),
            AmbientLightEnergy = 0.4f,
        };
        window.AddChild(new WorldEnvironment { Environment = environment });
        window.AddChild(new Camera3D { Position = new Vector3(0, 1.5f, 7), Current = true });
        window.AddChild(new DirectionalLight3D { RotationDegrees = new Vector3(-50, -30, 0), ShadowEnabled = true });

        var floor = new MeshInstance3D
        {
            Mesh = new PlaneMesh { Size = new Vector2(30, 30) },
            Position = new Vector3(0, -2.5f, 0),
            MaterialOverride = new StandardMaterial3D { AlbedoColor = new Color("24283b") },
        };
        window.AddChild(floor);

        var material = new StandardMaterial3D { AlbedoColor = new Color("f7768e"), Metallic = 0.3f, Roughness = 0.4f };
        var cube = new Area3D();
        cube.AddChild(new MeshInstance3D { Mesh = new BoxMesh(), MaterialOverride = material });
        cube.AddChild(new CollisionShape3D { Shape = new BoxShape3D() });
        window.AddChild(cube);

        var label = new Label { Text = "score 0", Position = new Vector2(16, 12) };
        label.AddThemeFontSizeOverride("font_size", 28);
        window.AddChild(label);

        // Tweens need the node to be in the tree, which it is once the window is added.
        cube.Ready += () => cube.CreateTween().SetLoops()
            .TweenProperty(cube, "rotation", new Vector3(Mathf.Tau, Mathf.Tau, 0), 3.0).AsRelative();

        int score = 0;
        var random = new Random();
        cube.InputEvent += (camera, @event, position, normal, shape) =>
        {
            if (@event is not InputEventMouseButton { Pressed: true, ButtonIndex: MouseButton.Left }) return;
            score++;
            label.Text = "score " + score;
            material.AlbedoColor = Color.FromHsv((float)random.NextDouble(), 0.6f, 1f);
            var target = new Vector3((float)(random.NextDouble() * 8 - 4), (float)(random.NextDouble() * 4 - 1.5), (float)(random.NextDouble() * 4 - 3));
            cube.CreateTween().TweenProperty(cube, "position", target, 0.25).SetTrans(Tween.TransitionType.Back);
        };
        return window;
    }
}
