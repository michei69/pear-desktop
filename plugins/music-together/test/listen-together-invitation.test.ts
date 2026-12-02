import { describe, expect, test } from "vitest";
import { roomCode, roomCodeFromInput, roomInviteLink } from "../listen-together/invitation.ts";

describe("listen together invitations", () => {
  test("accepts only eight-character codes", () => {
    expect(roomCode("abcdefgh")).toBe("ABCDEFGH");
    expect(roomCode("  ROOM1234 ")).toBe("ROOM1234");
    expect(roomCode("short")).toBeNull();
    expect(roomCode("toolongcode")).toBeNull();
    expect(roomCode("")).toBeNull();
  });

  test("reads codes out of invitation links and the app scheme", () => {
    expect(roomCodeFromInput("https://metrolist.cc/listen?code=ROOM1234")).toBe("ROOM1234");
    expect(roomCodeFromInput("https://metrolist.cc/party?r=ROOM1234")).toBe("ROOM1234");
    expect(roomCodeFromInput("metrolist://listen-together/ROOM1234")).toBe("ROOM1234");
    expect(roomCodeFromInput("metrolist://listen?code=ROOM1234")).toBe("ROOM1234");
    expect(roomCodeFromInput("just chatting")).toBeNull();
  });

  test("builds the share link", () => {
    expect(roomInviteLink("room1234")).toBe("https://metrolist.cc/listen?code=ROOM1234");
    expect(roomInviteLink("nope")).toBeNull();
  });
});
