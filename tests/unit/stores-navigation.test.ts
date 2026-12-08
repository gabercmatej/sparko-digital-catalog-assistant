import { describe, expect, it } from "vitest";
import { appleMapsDirectionsUrl, destinationQuery, geoUri, googleMapsDirectionsUrl, navigatesByAddress } from "@/lib/stores/navigation";

const withCoords = { lat: 46.0514, lng: 14.506, street: "Čopova ulica 1", postalCode: "1000", city: "Ljubljana", name: "Test trgovina" };
const noCoords = { ...withCoords, lat: null, lng: null };
const destParam = (url: string) => decodeURIComponent(url.split(/(?:destination|daddr)=/)[1]);

describe("googleMapsDirectionsUrl", () => {
  it("uses coordinates, comma kept, no origin", () => {
    const u = googleMapsDirectionsUrl(withCoords)!;
    expect(u).toBe("https://www.google.com/maps/dir/?api=1&destination=46.0514,14.506");
    expect(u).not.toMatch(/origin/);
  });
  it("rounds coordinates to 6 decimals", () => {
    const u = googleMapsDirectionsUrl({ ...withCoords, lat: 46.123456789, lng: 14.987654321 })!;
    expect(u).toBe("https://www.google.com/maps/dir/?api=1&destination=46.123457,14.987654");
  });
  it("falls back to an encoded address", () => {
    const u = googleMapsDirectionsUrl(noCoords)!;
    expect(u).not.toContain(" ");
    expect(u).not.toContain("Č");
    expect(u).toContain("%C4%8C");
    expect(destParam(u)).toBe("Čopova ulica 1, 1000 Ljubljana, Slovenija");
    expect(destParam(u)).toContain("Slovenija");
    expect(u).not.toMatch(/origin/);
  });
  it("address without postal code", () => {
    expect(destParam(googleMapsDirectionsUrl({ ...noCoords, postalCode: null })!)).toBe("Čopova ulica 1, Ljubljana, Slovenija");
  });
  it("ignores invalid coordinates and uses the address", () => {
    expect(navigatesByAddress({ ...withCoords, lat: 200 })).toBe(true);
    expect(destParam(googleMapsDirectionsUrl({ ...withCoords, lat: 200 })!)).toContain("Slovenija");
  });
  it("partial coordinates use the address", () => {
    expect(destinationQuery({ ...withCoords, lng: null })).toContain("Slovenija");
  });
  it("null when neither coordinates nor street/city", () => {
    expect(googleMapsDirectionsUrl({ ...noCoords, street: "", city: "" })).toBeNull();
    expect(googleMapsDirectionsUrl({ ...noCoords, street: "  " })).toBeNull();
    expect(googleMapsDirectionsUrl({ ...noCoords, city: "" })).toBeNull();
  });
});

describe("appleMapsDirectionsUrl", () => {
  it("uses daddr with coordinates", () => {
    expect(appleMapsDirectionsUrl(withCoords)).toBe("https://maps.apple.com/?daddr=46.0514,14.506");
  });
  it("address fallback and null", () => {
    expect(destParam(appleMapsDirectionsUrl(noCoords)!)).toBe("Čopova ulica 1, 1000 Ljubljana, Slovenija");
    expect(appleMapsDirectionsUrl({ ...noCoords, street: "" })).toBeNull();
  });
});

describe("geoUri", () => {
  it("only with coordinates, label encoded", () => {
    expect(geoUri(withCoords)).toBe("geo:46.0514,14.506?q=46.0514,14.506(Test%20trgovina)");
    expect(geoUri({ ...withCoords, name: "SPAR Šiška & Co" })).toContain("(SPAR%20%C5%A0i%C5%A1ka%20%26%20Co)");
  });
  it("null without coordinates", () => {
    expect(geoUri(noCoords)).toBeNull();
  });
});

describe("navigatesByAddress", () => {
  it("false with coordinates, true without", () => {
    expect(navigatesByAddress(withCoords)).toBe(false);
    expect(navigatesByAddress(noCoords)).toBe(true);
  });
});

describe("geoUri label escaping", () => {
  it("escapes parentheses in the store name", () => {
    const u = geoUri({ name: "SPAR (center)", lat: 46.05, lng: 14.5 } as never);
    expect(u).toContain("SPAR%20%28center%29");
  });
});
