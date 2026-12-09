"""RtlMap.find_assign resolves flattened hierarchical register names to the leaf name in the source text."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pipeline'))
from rtlmap import RtlMap

SRC = """module leaf(input clk, input rst, input [7:0] d, output reg [8:0] data_reg);
always @(posedge clk) begin
    if (rst) begin
        data_reg <= 0;
    end else begin
        data_reg <= {1'b1, d};
    end
end
endmodule
"""


class FindAssignLeafName(unittest.TestCase):
    def setUp(self):
        self.m = RtlMap(SRC)

    def test_plain_name(self):
        self.assertEqual(self.m.find_assign('data_reg', 1, 9), 4)
        self.assertEqual(self.m.find_assign('data_reg', 5, 7), 6)

    def test_hierarchical_name_matches_leaf(self):
        # after `flatten`, Yosys names the register uart_inst.uart_tx_inst.data_reg; the text says data_reg
        self.assertEqual(self.m.find_assign('uart_inst.uart_tx_inst.data_reg', 1, 9), 4)
        self.assertEqual(self.m.find_assign('u.data_reg', 5, 7), 6)

    def test_hierarchical_name_does_not_match_other_register(self):
        self.assertIsNone(self.m.find_assign('u.other_reg', 1, 9))
        self.assertIsNone(self.m.find_assign('data_reg.u', 1, 9))


if __name__ == '__main__':
    unittest.main()
