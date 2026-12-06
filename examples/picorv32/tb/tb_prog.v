// This is free and unencumbered software released into the public domain.
//
// Anyone is free to copy, modify, publish, use, compile, sell, or
// distribute this software, either in source code form or as a compiled
// binary, for any purpose, commercial or non-commercial, and by any
// means.

`timescale 1 ns / 1 ps

module testbench;
	reg clk = 1;
	reg resetn = 0;
	wire trap;

	always #5 clk = ~clk;

    reg [8*1024-1:0] waveform_file;
    integer active_cycles = 0;

    always @(posedge clk)
        if (resetn) active_cycles <= active_cycles + 1;

    initial begin
        if (!$value$plusargs("WAVE=%s", waveform_file))
            $fatal(1, "missing +WAVE=filename");
        $dumpfile(waveform_file);
        $dumpvars(0, testbench);
        repeat (100) @(posedge clk);
        resetn <= 1;
        wait (trap === 1'b1);
        $display("TRAP pc=%08x active_cycles=%0d time=%0t",
                 uut.reg_pc, active_cycles, $time);
        repeat (5) @(posedge clk);
        #1;
        $display("END trap=%b active_cycles=%0d time=%0t",trap,active_cycles,$time);
        $finish;
    end

    initial begin
        repeat (3000) @(posedge clk);
        $fatal(1, "RTL timeout");
    end

	wire mem_valid;
	wire mem_instr;
	reg mem_ready;
	wire [31:0] mem_addr;
	wire [31:0] mem_wdata;
	wire [3:0] mem_wstrb;
	reg  [31:0] mem_rdata;

	always @(posedge clk) begin
		if (mem_valid && mem_ready) begin
			if (mem_instr)
				$display("ifetch 0x%08x: 0x%08x", mem_addr, mem_rdata);
			else if (mem_wstrb)
				$display("write  0x%08x: 0x%08x (wstrb=%b)", mem_addr, mem_wdata, mem_wstrb);
			else
				$display("read   0x%08x: 0x%08x", mem_addr, mem_rdata);
		end
	end

	picorv32 #(
	) uut (
		.clk         (clk        ),
		.resetn      (resetn     ),
		.trap        (trap       ),
		.mem_valid   (mem_valid  ),
		.mem_instr   (mem_instr  ),
		.mem_ready   (mem_ready  ),
		.mem_addr    (mem_addr   ),
		.mem_wdata   (mem_wdata  ),
		.mem_wstrb   (mem_wstrb  ),
		.mem_rdata   (mem_rdata  )
	);

	reg [31:0] memory [0:255];

    reg [8*1024-1:0] program_file;
    initial begin
        if (!$value$plusargs("HEX=%s", program_file))
            $fatal(1, "missing +HEX=filename");
        $readmemh(program_file, memory);
    end

	always @(posedge clk) begin
		mem_ready <= 0;
		if (mem_valid && !mem_ready) begin
			if (mem_addr < 1024) begin
				mem_ready <= 1;
				mem_rdata <= memory[mem_addr >> 2];
				if (mem_wstrb[0]) memory[mem_addr >> 2][ 7: 0] <= mem_wdata[ 7: 0];
				if (mem_wstrb[1]) memory[mem_addr >> 2][15: 8] <= mem_wdata[15: 8];
				if (mem_wstrb[2]) memory[mem_addr >> 2][23:16] <= mem_wdata[23:16];
				if (mem_wstrb[3]) memory[mem_addr >> 2][31:24] <= mem_wdata[31:24];
			end
			/* add memory-mapped IO here */
		end
	end
endmodule
