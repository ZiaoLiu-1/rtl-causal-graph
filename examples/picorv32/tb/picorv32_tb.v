`timescale 1 ns / 1 ps

// Lightweight deterministic PicoRV32 testbench for relationship-driven testcase simulation.
// Keeps exact hierarchy `testbench.uut` so Yosys `sim -r pins.fst -scope testbench.uut` matches
// configs/picorv32.json out of the box, with fixed cycle length so Golden and DUT always align.
module testbench;
    reg clk = 0;
    reg resetn = 0;
    wire trap;

    wire        mem_valid;
    wire        mem_instr;
    reg         mem_ready = 0;
    wire [31:0] mem_addr;
    wire [31:0] mem_wdata;
    wire [ 3:0] mem_wstrb;
    reg  [31:0] mem_rdata = 32'h0000_0000;

    wire        mem_la_read;
    wire        mem_la_write;
    wire [31:0] mem_la_addr;
    wire [31:0] mem_la_wdata;
    wire [ 3:0] mem_la_wstrb;

    wire        pcpi_valid;
    wire [31:0] pcpi_insn;
    wire [31:0] pcpi_rs1;
    wire [31:0] pcpi_rs2;
    wire [31:0] eoi;
    wire        trace_valid;
    wire [35:0] trace_data;

    picorv32 uut (
        .clk          (clk),
        .resetn       (resetn),
        .trap         (trap),
        .mem_valid    (mem_valid),
        .mem_instr    (mem_instr),
        .mem_ready    (mem_ready),
        .mem_addr     (mem_addr),
        .mem_wdata    (mem_wdata),
        .mem_wstrb    (mem_wstrb),
        .mem_rdata    (mem_rdata),
        .mem_la_read  (mem_la_read),
        .mem_la_write (mem_la_write),
        .mem_la_addr  (mem_la_addr),
        .mem_la_wdata (mem_la_wdata),
        .mem_la_wstrb (mem_la_wstrb),
        .pcpi_valid   (pcpi_valid),
        .pcpi_insn    (pcpi_insn),
        .pcpi_rs1     (pcpi_rs1),
        .pcpi_rs2     (pcpi_rs2),
        .pcpi_wr      (1'b0),
        .pcpi_rd      (32'h0000_0000),
        .pcpi_wait    (1'b0),
        .pcpi_ready   (1'b0),
        .irq          (32'h0000_0000),
        .eoi          (eoi),
        .trace_valid  (trace_valid),
        .trace_data   (trace_data)
    );

    always #5 clk = ~clk;

    // 256 words (1 KB) SRAM pre-initialized with EBREAK so stray jumps behave deterministically
    reg [31:0] memory [0:255];
    reg [1023:0] prog_file;
    reg [1023:0] fst_file;
    integer max_cycles;
    integer i;

    initial begin
        for (i = 0; i < 256; i = i + 1)
            memory[i] = 32'h0010_0073; // EBREAK

        if (!$value$plusargs("PROG=%s", prog_file))
            prog_file = "program.hex";
        $readmemh(prog_file, memory);

        if (!$value$plusargs("FST=%s", fst_file))
            fst_file = "pins.fst";
        if (!$value$plusargs("CYCLES=%d", max_cycles))
            max_cycles = 110;

        $dumpfile(fst_file);
        $dumpvars(0, testbench.uut);

        resetn = 0;
        repeat (10) @(posedge clk);
        resetn = 1;
        repeat (max_cycles) @(posedge clk);
        $finish;
    end

    wire [7:0] word_addr = mem_addr[9:2];

    always @(posedge clk) begin
        mem_ready <= 1'b0;
        if (resetn && mem_valid && !mem_ready) begin
            mem_ready <= 1'b1;
            mem_rdata <= memory[word_addr];
            if (mem_wstrb[0]) memory[word_addr][ 7: 0] <= mem_wdata[ 7: 0];
            if (mem_wstrb[1]) memory[word_addr][15: 8] <= mem_wdata[15: 8];
            if (mem_wstrb[2]) memory[word_addr][23:16] <= mem_wdata[23:16];
            if (mem_wstrb[3]) memory[word_addr][31:24] <= mem_wdata[31:24];
        end
    end
endmodule
