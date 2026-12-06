## Design Context

### Users

RTL and verification engineers start with a failing simulation and need to find the clock edge and Verilog statement that explain a pin mismatch. Relate by Neo4j Hackathon judges have under two minutes to evaluate the live debugger. A software or graph engineer seeing RTL for the first time should be able to follow the same evidence.

### Brand Personality

Precise, calm, inspectable. Show the observed and expected pin values, the clock-edge waveform, the source statement and the live Cypher behind a claim. Use prose to help readers inspect that evidence.

### Aesthetic Direction

Use a light-only precision instrument with three token-driven presets.

- **Clinical** is the default. Braun and Linear inform the cool slate surfaces, restrained rules and Relate Day blue.
- **Editorial** draws on Stripe Docs and Linear Changelog. Crisp architectural paper, tight headings and sharp tabular contrast bring the evidence forward.
- **Lab Bench** draws on Tektronix and Teenage Engineering. Warm drafting vellum and technical corners frame the work. Limit the oscilloscope calibration texture to the waveform and cone.

Avoid dark neon glow, purple gradients, glassmorphism, stacked SaaS KPI cards, product-tour tooltips, gray text on colored backgrounds and pure black or white.

### Design Principles

1. **Synchronize evidence.** Keep the selected mismatch, waveform or cone, Verilog and Cypher on the same observation.
2. **Give evidence room.** Keep seven testcase rows above the Overview fold at 1440 × 900 and the waveform above the debugger composer. Keep copy and controls short enough to preserve that space.
3. **Reserve color for meaning.** Use blue for a recorded path, rust for a wrong value, green for its expectation and indigo for a control dependency. Pair each cue with a label or line style.
4. **Protect blind inspection.** Keep planted-change spoilers out of primary bundles and MCP. Fetch the reference only on explicit reveal and identify the attempt as non-blind afterward.
5. **Make inspection accessible and resilient.** Maintain at least 4.5:1 text contrast and 24 px targets. Support keyboard navigation, visible focus, reduced motion and recovery from load failures.
