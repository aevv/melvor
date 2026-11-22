// Signing keys and signatures, for release.json (Release.cs): ECDSA on the P-256 curve
// with SHA-256, from .NET itself (System.Security.Cryptography.ECDsa), so nothing is
// bundled with the host. Chosen over Ed25519, which .NET 10 does not have and would
// have meant shipping a library. WebCrypto in a Worker does the
// same thing: { name: "ECDSA", namedCurve: "P-256" }, signing with { hash: "SHA-256" }.
//
// The formats are the ones WebCrypto uses, so the registry needs no conversion:
//   public key   65 bytes, the uncompressed point (04, X, Y): WebCrypto's "raw".
//                Written as base64.
//   signature    64 bytes, r then s (IEEE P1363), not DER. Written as base64.
// A key's id is the first 8 bytes of its public key's SHA-256 in hex: a release names
// the key that signed it by id, so the host can hold several (a new registry key
// beside the old one).
//
// A key file (umitoo keygen) is JSON: { "umitooKey": 1, "public": "…", "private": "…" },
// the private half being the 32-byte number d. For a Worker, that is the JWK
// { kty: "EC", crv: "P-256", d, x, y } with each part in base64url (x and y are the
// two halves of the public key after its first byte). It is a secret: the CLI writes
// it readable by its owner only.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;

namespace Umitoo;

public sealed class KeyException(string message) : Exception(message);

public sealed class PublicKey
{
    public const int Size = 65;
    public const int SignatureSize = 64;
    private readonly byte[] _bytes;

    public PublicKey(byte[] bytes)
    {
        if (bytes.Length != Size || bytes[0] != 4) throw new KeyException($"a public key is {Size} bytes starting with 04 (an uncompressed P-256 point)");
        _bytes = (byte[])bytes.Clone();
        try
        {
            using ECDsa check = Open(); // refuses a point that is not on the curve
        }
        catch (CryptographicException)
        {
            throw new KeyException("the public key is not a point on P-256");
        }
        Id = Convert.ToHexStringLower(SHA256.HashData(_bytes), 0, 8);
    }

    public string Id { get; }
    public string Text => Convert.ToBase64String(_bytes);

    internal ECParameters Parameters(byte[]? d = null) => new()
    {
        Curve = ECCurve.NamedCurves.nistP256,
        Q = new ECPoint { X = _bytes[1..33], Y = _bytes[33..] },
        D = d,
    };

    private ECDsa Open() => ECDsa.Create(Parameters());

    public static PublicKey Parse(string base64)
    {
        try
        {
            return new PublicKey(Convert.FromBase64String(base64.Trim()));
        }
        catch (FormatException)
        {
            throw new KeyException($"a public key is {Size} bytes in base64");
        }
    }

    public bool Verify(byte[] message, byte[] signature)
    {
        if (signature.Length != SignatureSize) return false;
        using ECDsa key = Open();
        return key.VerifyData(message, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    }

    public override string ToString() => Id;
}

public sealed class SigningKey
{
    private readonly byte[] _d;

    /// <summary>From the private number and its public key. Throws KeyException when they are not a pair.</summary>
    public SigningKey(byte[] d, PublicKey publicKey)
    {
        if (d.Length != 32) throw new KeyException($"a private key is 32 bytes, not {d.Length}");
        _d = (byte[])d.Clone();
        Public = publicKey;
        try
        {
            byte[] probe = "umitoo"u8.ToArray();
            if (!Public.Verify(probe, Sign(probe))) throw new KeyException("the key file's public half doesn't belong to its private half");
        }
        catch (CryptographicException)
        {
            throw new KeyException("the key file's public half doesn't belong to its private half");
        }
    }

    public PublicKey Public { get; }

    public static SigningKey Generate()
    {
        using ECDsa key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        ECParameters p = key.ExportParameters(includePrivateParameters: true);
        return new SigningKey(p.D!, new PublicKey(new byte[] { 4 }.Concat(p.Q.X!).Concat(p.Q.Y!).ToArray()));
    }

    public byte[] Sign(byte[] message)
    {
        using ECDsa key = ECDsa.Create(Public.Parameters(_d));
        return key.SignData(message, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    }

    public string ToJson() => JsonSerializer.Serialize(
        new Dictionary<string, object> { ["umitooKey"] = 1, ["public"] = Public.Text, ["private"] = Convert.ToBase64String(_d) },
        new JsonSerializerOptions { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) + "\n";

    public static SigningKey Parse(string json)
    {
        try
        {
            using JsonDocument doc = JsonDocument.Parse(json);
            JsonElement root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("umitooKey", out JsonElement kind) || kind.GetInt32() != 1)
                throw new KeyException("not a umitoo key file");
            return new SigningKey(Convert.FromBase64String(root.GetProperty("private").GetString()!), PublicKey.Parse(root.GetProperty("public").GetString()!));
        }
        catch (Exception e) when (e is JsonException or FormatException or InvalidOperationException or KeyNotFoundException or ArgumentNullException)
        {
            throw new KeyException("not a umitoo key file");
        }
    }

    /// <summary>Writes a new key file, readable by its owner only. Never over an existing file.</summary>
    public void Save(string path)
    {
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using var writer = new StreamWriter(path, options);
        writer.Write(ToJson());
    }
}

/// <summary>The public keys a host trusts a release from.</summary>
public static class TrustedKeys
{
    /// <summary>
    /// The registry's keys, built into the host: the only keys a release verifies
    /// against (anything else needs developer mode). A new key is added beside the old
    /// one, never in its place, while releases signed with the old one are still
    /// installed.
    ///
    /// The one key here is the pre-launch key (id 43744abbd978f994, made 2026-11-19).
    /// Its private half is modding/keys/registry.key in this repo, git-ignored, and is
    /// not treated as a real secret: before going live it is replaced, not kept beside
    /// the new one, and every release is signed again.
    /// </summary>
    public static readonly IReadOnlyList<PublicKey> Registry = new[]
    {
        PublicKey.Parse("BOdkkd0QTCDh/2681YHurv/VmmZAmB+e13rxrTFXOu6Cec2t7f2pA58wPzf/5mJgqo6UNqMFEiRGU8RDhpnivyU="),
    };
}
