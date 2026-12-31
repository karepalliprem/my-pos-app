"""
Pure-Python ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1-6).

Zero external dependencies — designed for 100% offline local Wi-Fi pairing URLs.
"""

from __future__ import annotations

from typing import List, Tuple

# (version, total_data_codewords, ec_codewords_per_block, group1_blocks, group1_data_cw, group2_blocks, group2_data_cw, alignment_centers)
_VERSION_SPECS_M: List[Tuple[int, int, int, int, int, int, int, List[int]]] = [
    (1, 16, 10, 1, 16, 0, 0, []),
    (2, 28, 16, 1, 28, 0, 0, [6, 18]),
    (3, 44, 26, 1, 44, 0, 0, [6, 22]),
    (4, 64, 18, 2, 32, 0, 0, [6, 26]),
    (5, 86, 24, 2, 43, 0, 0, [6, 30]),
    (6, 108, 16, 4, 27, 0, 0, [6, 34]),
]

# GF(256) with primitive polynomial 0x11d
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(degree: int) -> List[int]:
    g = [1]
    for i in range(degree):
        ng = [0] * (len(g) + 1)
        alpha_i = _GF_EXP[i]
        for j, coeff in enumerate(g):
            ng[j] ^= coeff
            ng[j + 1] ^= _gf_mul(coeff, alpha_i)
        g = ng
    return g


def _rs_encode(data: List[int], ec_len: int) -> List[int]:
    gen = _rs_generator_poly(ec_len)
    buf = list(data) + [0] * ec_len
    for i in range(len(data)):
        factor = buf[i]
        if factor != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= _gf_mul(gen[j], factor)
    return buf[len(data) :]


def _bch_format_bits(ec_level_bits: int, mask_pattern: int) -> int:
    data = ((ec_level_bits & 0x3) << 3) | (mask_pattern & 0x7)
    d = data << 10
    gen = 0x537  # x^10 + x^8 + x^5 + x^4 + x^2 + x + 1
    for i in range(4, -1, -1):
        if d & (1 << (i + 10)):
            d ^= gen << i
    return ((data << 10) | d) ^ 0x5412


def _select_version(byte_len: int) -> Tuple[int, int, int, int, int, int, int, List[int]]:
    # Byte mode overhead: 4 bits mode + 8 bits length (versions 1-9)
    for spec in _VERSION_SPECS_M:
        total_data_cw = spec[1]
        if byte_len + 2 <= total_data_cw:
            return spec
    raise ValueError(f"QR payload too long ({byte_len} bytes; max 106 bytes).")


def _encode_data_codewords(payload: bytes, total_data_cw: int) -> List[int]:
    bits: List[int] = []

    def push_bits(val: int, count: int) -> None:
        for i in range(count - 1, -1, -1):
            bits.append((val >> i) & 1)

    push_bits(0b0100, 4)  # Byte mode indicator
    push_bits(len(payload), 8)  # Character count indicator (v1-9)
    for b in payload:
        push_bits(b, 8)

    max_bits = total_data_cw * 8
    terminator_len = min(4, max_bits - len(bits))
    push_bits(0, terminator_len)

    while len(bits) % 8 != 0:
        bits.append(0)

    out: List[int] = []
    for i in range(0, len(bits), 8):
        byte_val = 0
        for j in range(8):
            byte_val = (byte_val << 1) | bits[i + j]
        out.append(byte_val)

    pad_bytes = (0xEC, 0x11)
    idx = 0
    while len(out) < total_data_cw:
        out.append(pad_bytes[idx % 2])
        idx += 1
    return out


def _interleave_blocks(
    data_cw: List[int],
    ec_cw_per_block: int,
    g1_blocks: int,
    g1_data_cw: int,
    g2_blocks: int,
    g2_data_cw: int,
) -> List[int]:
    data_blocks: List[List[int]] = []
    ec_blocks: List[List[int]] = []
    offset = 0
    for _ in range(g1_blocks):
        blk = data_cw[offset : offset + g1_data_cw]
        offset += g1_data_cw
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_cw_per_block))
    for _ in range(g2_blocks):
        blk = data_cw[offset : offset + g2_data_cw]
        offset += g2_data_cw
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_cw_per_block))

    result: List[int] = []
    max_data = max(len(b) for b in data_blocks)
    for i in range(max_data):
        for blk in data_blocks:
            if i < len(blk):
                result.append(blk[i])
    for i in range(ec_cw_per_block):
        for blk in ec_blocks:
            result.append(blk[i])
    return result


def _mask_condition(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask_id == 5:
        return ((r * c) % 2 + (r * c) % 3) == 0
    if mask_id == 6:
        return (((r * c) % 2 + (r * c) % 3) % 2) == 0
    return (((r + c) % 2 + (r * c) % 3) % 2) == 0


def _build_base_matrix(version: int, align_centers: List[int]) -> Tuple[List[List[int]], List[List[bool]]]:
    size = 17 + 4 * version
    mat = [[0] * size for _ in range(size)]
    reserved = [[False] * size for _ in range(size)]

    def set_module(r: int, c: int, val: int) -> None:
        if 0 <= r < size and 0 <= c < size:
            mat[r][c] = val
            reserved[r][c] = True

    def place_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if not (0 <= r < size and 0 <= c < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    on_outer = dr in (0, 6) or dc in (0, 6)
                    in_inner = 2 <= dr <= 4 and 2 <= dc <= 4
                    set_module(r, c, 1 if (on_outer or in_inner) else 0)
                else:
                    set_module(r, c, 0)

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    # Alignment patterns (skip corners overlapping finder patterns)
    for r_center in align_centers:
        for c_center in align_centers:
            if reserved[r_center][c_center]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dist = max(abs(dr), abs(dc))
                    set_module(r_center + dr, c_center + dc, 0 if dist == 1 else 1)

    # Timing patterns
    for i in range(8, size - 8):
        val = 1 if i % 2 == 0 else 0
        if not reserved[6][i]:
            set_module(6, i, val)
        if not reserved[i][6]:
            set_module(i, 6, val)

    # Dark module
    set_module(size - 8, 8, 1)

    # Reserve format info areas (filled per mask)
    for i in range(9):
        if not reserved[8][i]:
            reserved[8][i] = True
        if not reserved[i][8]:
            reserved[i][8] = True
    for i in range(size - 8, size):
        reserved[8][i] = True
    for i in range(size - 7, size):
        reserved[i][8] = True

    return mat, reserved


def _apply_format_bits(mat: List[List[int]], size: int, mask_id: int) -> None:
    # ECC Level M => indicator bits 00
    fmt = _bch_format_bits(0b00, mask_id)

    def bit(i: int) -> int:
        return (fmt >> i) & 1

    # Around top-left finder
    tl_coords = [
        (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
        (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8),
    ]
    for idx, (r, c) in enumerate(tl_coords):
        mat[r][c] = bit(14 - idx)

    # Top-right & bottom-left copies (ISO/IEC 18004 Fig. 25)
    for i in range(8):
        mat[8][size - 1 - i] = bit(i)
    for i in range(7):
        mat[size - 1 - i][8] = bit(14 - i)


def _place_codewords(
    mat: List[List[int]],
    reserved: List[List[bool]],
    codewords: List[int],
    mask_id: int,
) -> None:
    size = len(mat)
    bits: List[int] = []
    for cw in codewords:
        for i in range(7, -1, -1):
            bits.append((cw >> i) & 1)

    bit_idx = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        row_range = range(size - 1, -1, -1) if upward else range(size)
        for row in row_range:
            for dc in (0, -1):
                c = col + dc
                if reserved[row][c]:
                    continue
                b = bits[bit_idx] if bit_idx < len(bits) else 0
                bit_idx += 1
                if _mask_condition(mask_id, row, c):
                    b ^= 1
                mat[row][c] = b
        upward = not upward
        col -= 2


def _penalty_score(mat: List[List[int]]) -> int:
    size = len(mat)
    score = 0

    # Rule 1: runs of 5+ same color in rows and columns
    for is_row in (True, False):
        for i in range(size):
            run_val = mat[i][0] if is_row else mat[0][i]
            run_len = 1
            for j in range(1, size):
                val = mat[i][j] if is_row else mat[j][i]
                if val == run_val:
                    run_len += 1
                else:
                    if run_len >= 5:
                        score += 3 + (run_len - 5)
                    run_val = val
                    run_len = 1
            if run_len >= 5:
                score += 3 + (run_len - 5)

    # Rule 2: 2x2 blocks of same color
    for r in range(size - 1):
        for c in range(size - 1):
            v = mat[r][c]
            if v == mat[r][c + 1] == mat[r + 1][c] == mat[r + 1][c + 1]:
                score += 3

    # Rule 3: finder-like pattern 1011101 with 4 light modules on either side
    pat_a = (1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0)
    pat_b = (0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1)
    for i in range(size):
        row = tuple(mat[i])
        col_seq = tuple(mat[r][i] for r in range(size))
        for j in range(size - 10):
            if row[j : j + 11] in (pat_a, pat_b):
                score += 40
            if col_seq[j : j + 11] in (pat_a, pat_b):
                score += 40

    # Rule 4: dark module balance
    dark = sum(sum(r) for r in mat)
    total = size * size
    pct = (dark * 100) / total
    score += int(abs(pct - 50) // 5) * 10
    return score


def encode_qr_matrix(text: str) -> List[List[int]]:
    payload = text.encode("utf-8")
    version, total_data_cw, ec_cw_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw, align = _select_version(
        len(payload)
    )
    data_cw = _encode_data_codewords(payload, total_data_cw)
    all_cw = _interleave_blocks(data_cw, ec_cw_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw)

    base_mat, reserved = _build_base_matrix(version, align)
    size = len(base_mat)

    best_mat: List[List[int]] | None = None
    best_score = 10**9
    for mask_id in range(8):
        candidate = [row[:] for row in base_mat]
        _place_codewords(candidate, reserved, all_cw, mask_id)
        _apply_format_bits(candidate, size, mask_id)
        sc = _penalty_score(candidate)
        if sc < best_score:
            best_score = sc
            best_mat = candidate

    assert best_mat is not None
    return best_mat


def generate_qr_svg(text: str, module_px: int = 6, border: int = 4) -> str:
    mat = encode_qr_matrix(text)
    size = len(mat)
    dim = (size + border * 2) * module_px
    paths: List[str] = []
    for r, row in enumerate(mat):
        y = (r + border) * module_px
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                x = (start + border) * module_px
                w = (c - start) * module_px
                paths.append(f"M{x},{y}h{w}v{module_px}h{-w}z")
            else:
                c += 1
    d = "".join(paths)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" '
        f'width="{dim}" height="{dim}" shape-rendering="crispEdges" role="img" '
        f'aria-label="QR Code">'
        f'<rect width="{dim}" height="{dim}" fill="#ffffff"/>'
        f'<path d="{d}" fill="#0f172a"/>'
        f"</svg>"
    )
