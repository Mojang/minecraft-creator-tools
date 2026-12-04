// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Unit tests for DebugMessageStreamParser, the length-prefixed framing used by
 * the Minecraft script debug protocol: valid, fragmented, and combined frames,
 * reset, and the actionable errors for malformed input. The same framing is
 * also exercised with inert protocol frames in DebugProtocolConformanceTest.
 */

import { expect } from "chai";
import DebugMessageStreamParser, { MAX_DEBUG_MESSAGE_LENGTH } from "../debugger/DebugMessageStreamParser";

describe("Debug protocol framing", function () {
  describe("DebugMessageStreamParser", function () {
    it("should parse valid length-prefixed messages", function () {
      const parser = new DebugMessageStreamParser();
      const messages: unknown[] = [];

      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      // Create a valid message
      const envelope = { type: "event", event: { type: "TestEvent" } };
      const json = JSON.stringify(envelope);
      const jsonBuffer = Buffer.from(json);
      const messageLength = jsonBuffer.byteLength + 1;
      let lengthStr = "00000000" + messageLength.toString(16) + "\n";
      lengthStr = lengthStr.substring(lengthStr.length - 9);

      const buffer = Buffer.concat([Buffer.from(lengthStr), jsonBuffer, Buffer.from("\n")]);

      parser.write(buffer);

      expect(messages.length).to.equal(1);
      expect((messages[0] as any).type).to.equal("event");
    });

    it("should handle fragmented messages", function () {
      const parser = new DebugMessageStreamParser();
      const messages: unknown[] = [];

      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      const envelope = { type: "event", event: { type: "FragmentedTest" } };
      const json = JSON.stringify(envelope);
      const jsonBuffer = Buffer.from(json);
      const messageLength = jsonBuffer.byteLength + 1;
      let lengthStr = "00000000" + messageLength.toString(16) + "\n";
      lengthStr = lengthStr.substring(lengthStr.length - 9);

      const fullBuffer = Buffer.concat([Buffer.from(lengthStr), jsonBuffer, Buffer.from("\n")]);

      // Send in fragments
      parser.write(fullBuffer.slice(0, 5));
      expect(messages.length).to.equal(0);

      parser.write(fullBuffer.slice(5, 15));
      expect(messages.length).to.equal(0);

      parser.write(fullBuffer.slice(15));
      expect(messages.length).to.equal(1);
    });

    it("should handle multiple messages in one buffer", function () {
      const parser = new DebugMessageStreamParser();
      const messages: unknown[] = [];

      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      function createMessage(type: string): Buffer {
        const envelope = { type: "event", event: { type } };
        const json = JSON.stringify(envelope);
        const jsonBuffer = Buffer.from(json);
        const messageLength = jsonBuffer.byteLength + 1;
        let lengthStr = "00000000" + messageLength.toString(16) + "\n";
        lengthStr = lengthStr.substring(lengthStr.length - 9);
        return Buffer.concat([Buffer.from(lengthStr), jsonBuffer, Buffer.from("\n")]);
      }

      const combined = Buffer.concat([createMessage("First"), createMessage("Second"), createMessage("Third")]);

      parser.write(combined);

      expect(messages.length).to.equal(3);
    });

    it("should reset state on parser.reset()", function () {
      const parser = new DebugMessageStreamParser();

      // Write partial data
      parser.write(Buffer.from("00000"));

      parser.reset();

      // Now write a complete message
      const messages: unknown[] = [];
      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      const envelope = { type: "event", event: { type: "AfterReset" } };
      const json = JSON.stringify(envelope);
      const jsonBuffer = Buffer.from(json);
      const messageLength = jsonBuffer.byteLength + 1;
      let lengthStr = "00000000" + messageLength.toString(16) + "\n";
      lengthStr = lengthStr.substring(lengthStr.length - 9);

      const buffer = Buffer.concat([Buffer.from(lengthStr), jsonBuffer, Buffer.from("\n")]);
      parser.write(buffer);

      expect(messages.length).to.equal(1);
    });
  });

  describe("DebugMessageStreamParser framing errors", function () {
    function collectErrors(parser: DebugMessageStreamParser): string[] {
      const errors: string[] = [];
      parser.onError.subscribe((_, error) => {
        errors.push(error.message);
      });
      return errors;
    }

    it("reports an actionable error for a non-framing byte stream", function () {
      const parser = new DebugMessageStreamParser();
      const errors = collectErrors(parser);

      parser.write(Buffer.from("HTTP/1.1 400 Bad Request\r\n"));

      expect(errors.length).to.be.greaterThan(0);
      expect(errors[0]).to.include("Malformed frame header");
      expect(errors[0], "the error must show what arrived").to.include("HTTP/1.1");
    });

    it("rejects a length header that is not exactly 8 hex digits", function () {
      const parser = new DebugMessageStreamParser();
      const errors = collectErrors(parser);

      // parseInt would silently accept this as 4; the parser must not.
      parser.write(Buffer.from("0000004Z\n{}\n"));

      expect(errors.some((m) => m.includes("expected exactly 8 hexadecimal digits"))).to.be.true;
    });

    it("refuses an absurd frame length instead of waiting forever", function () {
      const parser = new DebugMessageStreamParser();
      const errors = collectErrors(parser);

      parser.write(Buffer.from("7fffffff\n"));

      expect(errors.some((m) => m.includes(`${MAX_DEBUG_MESSAGE_LENGTH}-byte maximum`))).to.be.true;
    });

    it("reports an actionable error for a non-JSON frame body", function () {
      const parser = new DebugMessageStreamParser();
      const errors = collectErrors(parser);

      const body = "this is not json\n";
      const lengthStr = ("00000000" + body.length.toString(16)).slice(-8);
      parser.write(Buffer.from(lengthStr + "\n" + body));

      expect(errors.some((m) => m.includes("Malformed frame body") && m.includes("this is not json"))).to.be.true;
    });

    it("a fatal parse error drops frames buffered behind the malformed one and stops the stream", function () {
      // Regression: after dispatching onError (which synchronously tears
      // the session down upstream), the parser kept processing the buffer
      // and delivered a valid frame that arrived in the SAME socket chunk
      // as the malformed one - publishing stale stats into a session that
      // had already disconnected.
      const parser = new DebugMessageStreamParser();
      const errors = collectErrors(parser);
      const messages: unknown[] = [];

      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      const frame = (json: string) =>
        ("00000000" + (Buffer.from(json).byteLength + 1).toString(16)).slice(-8) + "\n" + json + "\n";

      const badBody = "this is not json\n";
      const badFrame = ("00000000" + badBody.length.toString(16)).slice(-8) + "\n" + badBody;
      const statJson = JSON.stringify({ type: "event", event: { type: "StatEvent2", tick: 42, stats: [] } });

      // One socket chunk: a malformed-JSON frame, then a valid StatEvent2.
      parser.write(Buffer.from(badFrame + frame(statJson)));

      expect(errors.length).to.equal(1);
      expect(messages.length, "the frame buffered behind the malformed one must not be delivered").to.equal(0);

      // Late socket data racing the teardown is dropped, not parsed.
      parser.write(Buffer.from(frame(statJson)));
      expect(messages.length).to.equal(0);

      // reset() - a new session beginning - revives the parser.
      parser.reset();
      parser.write(Buffer.from(frame(statJson)));
      expect(messages.length).to.equal(1);
    });

    it("parses messages split across the length header and body boundaries", function () {
      const parser = new DebugMessageStreamParser();
      const messages: unknown[] = [];

      parser.onMessage.subscribe((_, msg) => {
        messages.push(msg);
      });

      const envelope = { type: "event", event: { type: "SplitTest" } };
      const json = JSON.stringify(envelope);
      const messageLength = Buffer.from(json).byteLength + 1;
      const frame = Buffer.from(("00000000" + messageLength.toString(16)).slice(-8) + "\n" + json + "\n");

      // One byte at a time: worst-case TCP fragmentation.
      for (let i = 0; i < frame.length; i++) {
        parser.write(frame.subarray(i, i + 1));
      }

      expect(messages.length).to.equal(1);
      expect((messages[0] as any).event.type).to.equal("SplitTest");
    });
  });
});
