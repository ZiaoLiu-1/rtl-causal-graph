// Written for the RTL Causal Graph uart example; NOT part of alexforencich/verilog-uart.
// Loopback wrapper: the uart's txd output drives its own rxd input, so one testbench checks both directions.
`timescale 1ns / 1ps
module uart_loop (
    input  wire        clk,
    input  wire        rst,
    input  wire [7:0]  s_axis_tdata,
    input  wire        s_axis_tvalid,
    output wire        s_axis_tready,
    output wire [7:0]  m_axis_tdata,
    output wire        m_axis_tvalid,
    input  wire        m_axis_tready,
    output wire        txd,
    output wire        tx_busy,
    output wire        rx_busy,
    output wire        rx_overrun_error,
    output wire        rx_frame_error,
    input  wire [15:0] prescale
);
uart #(.DATA_WIDTH(8)) uart_inst (
    .clk(clk), .rst(rst),
    .s_axis_tdata(s_axis_tdata), .s_axis_tvalid(s_axis_tvalid), .s_axis_tready(s_axis_tready),
    .m_axis_tdata(m_axis_tdata), .m_axis_tvalid(m_axis_tvalid), .m_axis_tready(m_axis_tready),
    .rxd(txd), .txd(txd),
    .tx_busy(tx_busy), .rx_busy(rx_busy), .rx_overrun_error(rx_overrun_error), .rx_frame_error(rx_frame_error),
    .prescale(prescale)
);
endmodule
