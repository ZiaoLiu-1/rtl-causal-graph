"""Pure-Python zero-dependency RV32I assembler for generating PicoRV32 testcases on the fly.

Supports labels, x0-x31 + ABI register names, and standard RV32I instructions:
  R-type : ADD, SUB, SLL, SLT, SLTU, XOR, SRL, SRA, OR, AND
  I-type : ADDI, SLTI, SLTIU, XORI, ORI, ANDI, SLLI, SRLI, SRAI
  Loads  : LB, LH, LW, LBU, LHU          (syntax: lw rd, imm(rs1))
  Stores : SB, SH, SW                    (syntax: sw rs2, imm(rs1))
  Branch : BEQ, BNE, BLT, BGE, BLTU, BGEU (target: label or signed byte offset)
  Jumps  : JAL, JALR, J (pseudo), RET (pseudo)
  Upper  : LUI, AUIPC
  System : EBREAK, ECALL, NOP, MV, LI
"""
import re

ABI_REGS = {
    'zero': 0, 'ra': 1, 'sp': 2, 'gp': 3, 'tp': 4,
    't0': 5, 't1': 6, 't2': 7, 's0': 8, 'fp': 8, 's1': 9,
    'a0': 10, 'a1': 11, 'a2': 12, 'a3': 13, 'a4': 14, 'a5': 15, 'a6': 16, 'a7': 17,
    's2': 18, 's3': 19, 's4': 20, 's5': 21, 's6': 22, 's7': 23,
    's8': 24, 's9': 25, 's10': 26, 's11': 27,
    't3': 28, 't4': 29, 't5': 30, 't6': 31,
}

R_TYPE = {
    'add':  (0x33, 0x0, 0x00),
    'sub':  (0x33, 0x0, 0x20),
    'sll':  (0x33, 0x1, 0x00),
    'slt':  (0x33, 0x2, 0x00),
    'sltu': (0x33, 0x3, 0x00),
    'xor':  (0x33, 0x4, 0x00),
    'srl':  (0x33, 0x5, 0x00),
    'sra':  (0x33, 0x5, 0x20),
    'or':   (0x33, 0x6, 0x00),
    'and':  (0x33, 0x7, 0x00),
}

I_ALU = {
    'addi':  (0x13, 0x0),
    'slti':  (0x13, 0x2),
    'sltiu': (0x13, 0x3),
    'xori':  (0x13, 0x4),
    'ori':   (0x13, 0x6),
    'andi':  (0x13, 0x7),
}

I_SHIFT = {
    'slli': (0x13, 0x1, 0x00),
    'srli': (0x13, 0x5, 0x00),
    'srai': (0x13, 0x5, 0x20),
}

LOADS = {
    'lb':  0x0, 'lh': 0x1, 'lw': 0x2, 'lbu': 0x4, 'lhu': 0x5,
}

STORES = {
    'sb': 0x0, 'sh': 0x1, 'sw': 0x2,
}

BRANCHES = {
    'beq': 0x0, 'bne': 0x1, 'blt': 0x4, 'bge': 0x5, 'bltu': 0x6, 'bgeu': 0x7,
}


def parse_reg(tok: str, lineno: int) -> int:
    t = tok.strip().lower()
    if t in ABI_REGS:
        return ABI_REGS[t]
    m = re.fullmatch(r'x(\d+)', t)
    if m:
        r = int(m.group(1))
        if 0 <= r <= 31:
            return r
    raise ValueError(f'Line {lineno}: unknown register {tok!r}')


def parse_int(tok: str, lineno: int) -> int:
    try:
        return int(tok.strip(), 0)
    except ValueError:
        raise ValueError(f'Line {lineno}: invalid integer {tok!r}') from None


def parse_mem_operand(tok: str, lineno: int) -> tuple[int, int]:
    m = re.fullmatch(r'\s*([^()]+)\(\s*([^()]+)\s*\)\s*', tok)
    if not m:
        raise ValueError(f'Line {lineno}: expected imm(rs1) memory operand, got {tok!r}')
    return parse_int(m.group(1), lineno), parse_reg(m.group(2), lineno)


def check_signed(val: int, bits: int, lineno: int, what: str) -> int:
    lo, hi = -(1 << (bits - 1)), (1 << (bits - 1)) - 1
    if not (lo <= val <= hi):
        raise ValueError(f'Line {lineno}: {what} {val} out of signed {bits}-bit range [{lo}, {hi}]')
    return val & ((1 << bits) - 1)


def enc_r(opcode, rd, f3, rs1, rs2, f7) -> int:
    return ((f7 & 0x7F) << 25) | ((rs2 & 0x1F) << 20) | ((rs1 & 0x1F) << 15) | ((f3 & 0x7) << 12) | ((rd & 0x1F) << 7) | opcode


def enc_i(opcode, rd, f3, rs1, imm12) -> int:
    return ((imm12 & 0xFFF) << 20) | ((rs1 & 0x1F) << 15) | ((f3 & 0x7) << 12) | ((rd & 0x1F) << 7) | opcode


def enc_s(opcode, f3, rs1, rs2, imm12) -> int:
    imm = imm12 & 0xFFF
    return (((imm >> 5) & 0x7F) << 25) | ((rs2 & 0x1F) << 20) | ((rs1 & 0x1F) << 15) | ((f3 & 0x7) << 12) | ((imm & 0x1F) << 7) | opcode


def enc_b(opcode, f3, rs1, rs2, off) -> int:
    if off % 2 != 0:
        raise ValueError(f'Branch offset {off} must be 2-byte aligned')
    imm = off & 0x1FFF
    b12 = (imm >> 12) & 0x1
    b11 = (imm >> 11) & 0x1
    b10_5 = (imm >> 5) & 0x3F
    b4_1 = (imm >> 1) & 0xF
    return (b12 << 31) | (b10_5 << 25) | ((rs2 & 0x1F) << 20) | ((rs1 & 0x1F) << 15) | ((f3 & 0x7) << 12) | (b4_1 << 8) | (b11 << 7) | opcode


def enc_u(opcode, rd, imm20) -> int:
    return ((imm20 & 0xFFFFF) << 12) | ((rd & 0x1F) << 7) | opcode


def enc_j(opcode, rd, off) -> int:
    if off % 2 != 0:
        raise ValueError(f'JAL offset {off} must be 2-byte aligned')
    imm = off & 0x1FFFFF
    b20 = (imm >> 20) & 0x1
    b10_1 = (imm >> 1) & 0x3FF
    b11 = (imm >> 11) & 0x1
    b19_12 = (imm >> 12) & 0xFF
    return (b20 << 31) | (b10_1 << 21) | (b11 << 20) | (b19_12 << 12) | ((rd & 0x1F) << 7) | opcode


def assemble(source: str) -> list[int]:
    """Assemble RV32I source text into a list of 32-bit unsigned instruction words."""
    labels: dict[str, int] = {}
    parsed: list[tuple[int, int, str, list[str]]] = []

    pc = 0
    for lineno, raw in enumerate(source.splitlines(), 1):
        line = re.sub(r'(#|//|;).*$', '', raw).strip()
        if not line:
            continue
        while ':' in line:
            lbl, rest = line.split(':', 1)
            lbl = lbl.strip()
            if not re.fullmatch(r'[A-Za-z_]\w*', lbl):
                raise ValueError(f'Line {lineno}: invalid label {lbl!r}')
            if lbl in labels:
                raise ValueError(f'Line {lineno}: duplicate label {lbl!r}')
            labels[lbl] = pc
            line = rest.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        op = parts[0].lower()
        ops = [x.strip() for x in parts[1].split(',')] if len(parts) > 1 and parts[1].strip() else []
        parsed.append((lineno, pc, op, ops))
        pc += 4

    if not parsed:
        raise ValueError('Assembly program is empty.')
    if len(parsed) > 250:
        raise ValueError(f'Program has {len(parsed)} instructions (max 250 for 1 KB testbench RAM).')

    def resolve_target(tok: str, cur_pc: int, lineno: int) -> int:
        if tok in labels:
            return labels[tok] - cur_pc
        return parse_int(tok, lineno)

    words: list[int] = []
    for lineno, cur_pc, op, ops in parsed:
        if op == 'nop':
            words.append(enc_i(0x13, 0, 0, 0, 0))
        elif op == 'ebreak':
            words.append(0x00100073)
        elif op == 'ecall':
            words.append(0x00000073)
        elif op == 'ret':
            words.append(enc_i(0x67, 0, 0, 1, 0))
        elif op == 'mv':
            if len(ops) != 2:
                raise ValueError(f'Line {lineno}: mv expects 2 operands')
            words.append(enc_i(0x13, parse_reg(ops[0], lineno), 0, parse_reg(ops[1], lineno), 0))
        elif op == 'li':
            if len(ops) != 2:
                raise ValueError(f'Line {lineno}: li expects 2 operands')
            imm = check_signed(parse_int(ops[1], lineno), 12, lineno, 'li immediate')
            words.append(enc_i(0x13, parse_reg(ops[0], lineno), 0, 0, imm))
        elif op == 'j':
            if len(ops) != 1:
                raise ValueError(f'Line {lineno}: j expects 1 operand')
            off = resolve_target(ops[0], cur_pc, lineno)
            check_signed(off, 21, lineno, 'jump offset')
            words.append(enc_j(0x6F, 0, off))
        elif op in R_TYPE:
            if len(ops) != 3:
                raise ValueError(f'Line {lineno}: {op} expects 3 operands')
            opcode, f3, f7 = R_TYPE[op]
            words.append(enc_r(opcode, parse_reg(ops[0], lineno), f3, parse_reg(ops[1], lineno), parse_reg(ops[2], lineno), f7))
        elif op in I_ALU:
            if len(ops) != 3:
                raise ValueError(f'Line {lineno}: {op} expects 3 operands')
            opcode, f3 = I_ALU[op]
            imm = check_signed(parse_int(ops[2], lineno), 12, lineno, f'{op} immediate')
            words.append(enc_i(opcode, parse_reg(ops[0], lineno), f3, parse_reg(ops[1], lineno), imm))
        elif op in I_SHIFT:
            if len(ops) != 3:
                raise ValueError(f'Line {lineno}: {op} expects 3 operands')
            opcode, f3, f7 = I_SHIFT[op]
            shamt = parse_int(ops[2], lineno)
            if not (0 <= shamt <= 31):
                raise ValueError(f'Line {lineno}: shift amount {shamt} must be 0..31')
            words.append(enc_i(opcode, parse_reg(ops[0], lineno), f3, parse_reg(ops[1], lineno), (f7 << 5) | shamt))
        elif op in LOADS:
            if len(ops) != 2:
                raise ValueError(f'Line {lineno}: {op} expects 2 operands: rd, imm(rs1)')
            imm, rs1 = parse_mem_operand(ops[1], lineno)
            words.append(enc_i(0x03, parse_reg(ops[0], lineno), LOADS[op], rs1, check_signed(imm, 12, lineno, 'load offset')))
        elif op in STORES:
            if len(ops) != 2:
                raise ValueError(f'Line {lineno}: {op} expects 2 operands: rs2, imm(rs1)')
            imm, rs1 = parse_mem_operand(ops[1], lineno)
            words.append(enc_s(0x23, STORES[op], rs1, parse_reg(ops[0], lineno), check_signed(imm, 12, lineno, 'store offset')))
        elif op in BRANCHES:
            if len(ops) != 3:
                raise ValueError(f'Line {lineno}: {op} expects 3 operands: rs1, rs2, target')
            off = resolve_target(ops[2], cur_pc, lineno)
            check_signed(off, 13, lineno, 'branch offset')
            words.append(enc_b(0x63, BRANCHES[op], parse_reg(ops[0], lineno), parse_reg(ops[1], lineno), off))
        elif op == 'jal':
            if len(ops) == 1:
                rd, target = 1, ops[0]
            elif len(ops) == 2:
                rd, target = parse_reg(ops[0], lineno), ops[1]
            else:
                raise ValueError(f'Line {lineno}: jal expects 1 or 2 operands')
            off = resolve_target(target, cur_pc, lineno)
            check_signed(off, 21, lineno, 'jal offset')
            words.append(enc_j(0x6F, rd, off))
        elif op == 'jalr':
            if len(ops) == 2:
                imm, rs1 = parse_mem_operand(ops[1], lineno)
                rd = parse_reg(ops[0], lineno)
            elif len(ops) == 3:
                rd, rs1, imm = parse_reg(ops[0], lineno), parse_reg(ops[1], lineno), parse_int(ops[2], lineno)
            else:
                raise ValueError(f'Line {lineno}: jalr expects rd, imm(rs1) or rd, rs1, imm')
            words.append(enc_i(0x67, rd, 0, rs1, check_signed(imm, 12, lineno, 'jalr offset')))
        elif op in ('lui', 'auipc'):
            if len(ops) != 2:
                raise ValueError(f'Line {lineno}: {op} expects 2 operands')
            imm20 = parse_int(ops[1], lineno) & 0xFFFFF
            words.append(enc_u(0x37 if op == 'lui' else 0x17, parse_reg(ops[0], lineno), imm20))
        else:
            raise ValueError(f'Line {lineno}: unsupported RV32I instruction {op!r}')

    return words


def to_hex_lines(words: list[int]) -> str:
    return '\n'.join(f'{w:08x}' for w in words) + '\n'


if __name__ == '__main__':
    import sys
    src = sys.stdin.read() if len(sys.argv) < 2 else open(sys.argv[1]).read()
    ws = assemble(src)
    sys.stdout.write(to_hex_lines(ws))
