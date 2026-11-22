#!/usr/bin/env python3
"""Finds ShaderRD::setup in a stripped Godot export template and prints its line for
engine-table.txt.

    find-setup.py <engine binary>

How: every built-in shader class calls ShaderRD::setup from its constructor with its
own name as the last argument, and the names are in the binary. So for a few of them:
find the string, find the instruction that loads its address, and take the first call
after it. They must all agree. Then the function's first instructions are cut at 14
bytes or more, and refused if any of them depends on where it sits.

Needs readelf and objdump (binutils). Works on fixed-address (non-PIE) x86-64
executables, which is what the official Linux templates are.
"""
import re
import struct
import subprocess
import sys

NAMES = [b"CanvasShaderRD", b"SkyShaderRD", b"ParticlesShaderRD", b"TonemapShaderRD"]
DETOUR = 14


def run(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True).stdout


def main(path):
    data = open(path, "rb").read()
    if "EXEC" not in run("readelf", "-h", path):
        sys.exit("not a fixed-address executable: addresses would need a load base")
    sections = [
        (m[1], int(m[2], 16), int(m[3], 16), int(m[4], 16))
        for m in re.finditer(r"\]\s+(\S+)\s+\S+\s+([0-9a-f]{16})\s+([0-9a-f]+)\s+([0-9a-f]+)", run("readelf", "-SW", path))
    ]
    _, text_addr, text_off, text_size = next(s for s in sections if s[0] == ".text")

    def address(offset):
        for _, addr, off, size in sections:
            if addr and off <= offset < off + size:
                return addr + offset - off
        return None

    def disassemble(start, length):
        out = run("objdump", "-d", "-M", "intel", f"--start-address={start:#x}", f"--stop-address={start + length:#x}", path)
        return re.findall(r"^\s*([0-9a-f]+):\t((?:[0-9a-f]{2} )+)\s*(.*)$", out, re.M)

    found = {}
    for name in NAMES:
        at = data.find(b"\0" + name + b"\0")
        if at < 0:
            continue
        string = address(at + 1)
        # mov r32, imm32 with the string's address (the binary is not position independent)
        ref = data.find(struct.pack("<I", string), text_off, text_off + text_size)
        if ref < 0:
            continue
        ref_addr = text_addr + ref - text_off
        # start decoding one byte before the immediate: the opcode of mov r32, imm32
        # (two before, with a REX prefix, for r8d and up)
        for back in (1, 2):
            calls = [i for i in disassemble(ref_addr - back, 48) if i[2].startswith("call")]
            if calls:
                found[name.decode()] = int(calls[0][2].split()[1], 16)
                break
    if len(found) < 2 or len(set(found.values())) != 1:
        sys.exit(f"the shader constructors do not agree on one function: {found}")
    setup = next(iter(found.values()))

    size, taken = 0, b""
    for addr, raw, text in disassemble(setup, 64):
        if size >= DETOUR:
            break
        if int(addr, 16) != setup + size:
            sys.exit("could not decode the start of the function")
        if re.match(r"(call|j\w+|ret|loop)", text) or "rip" in text:
            sys.exit(f"the function starts with an instruction that cannot be moved: {text}")
        taken += bytes.fromhex(raw)
        size = len(taken)

    version = re.search(rb"\0(\d+\.\d+(?:\.\d+)?\.[a-z0-9]+(?:\.mono)?\.official)\0", data)
    version = version[1].decode() if version else None
    if not version:
        v = re.search(rb"Godot Engine v(\d[^\0]*\.official)\0", data)
        version = v[1].decode() if v else "UNKNOWN"
    commit = re.search(rb"\0([0-9a-f]{40})\0", data)
    version += "." + (commit[1][:9].decode() if commit else "UNKNOWN")

    print(f"# agreed by: {', '.join(found)}", file=sys.stderr)
    print(f"{version}  ShaderRD::setup  {setup:#x}  {taken.hex()}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
