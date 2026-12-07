import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  mapCountryToXiaomiTokenplanRegion,
  getEgressRegion,
  _resetEgressRegionCache,
  GEOIP_PROVIDERS,
} from "../../src/lib/network/egressRegion.js";

describe("egressRegion multi-source fallback", () => {
  beforeEach(() => {
    _resetEgressRegionCache();
  });

  describe("mapCountryToXiaomiTokenplanRegion", () => {
    it("maps Greater China countries to cn", () => {
      expect(mapCountryToXiaomiTokenplanRegion("CN")).toBe("cn");
      expect(mapCountryToXiaomiTokenplanRegion("cn")).toBe("cn");
      expect(mapCountryToXiaomiTokenplanRegion("HK")).toBe("cn");
      expect(mapCountryToXiaomiTokenplanRegion("MO")).toBe("cn");
      expect(mapCountryToXiaomiTokenplanRegion("TW")).toBe("cn");
    });

    it("maps European countries to ams", () => {
      expect(mapCountryToXiaomiTokenplanRegion("NL")).toBe("ams");
      expect(mapCountryToXiaomiTokenplanRegion("DE")).toBe("ams");
      expect(mapCountryToXiaomiTokenplanRegion("FR")).toBe("ams");
      expect(mapCountryToXiaomiTokenplanRegion("GB")).toBe("ams");
    });

    it("maps other countries to sgp default", () => {
      expect(mapCountryToXiaomiTokenplanRegion("SG")).toBe("sgp");
      expect(mapCountryToXiaomiTokenplanRegion("US")).toBe("sgp");
      expect(mapCountryToXiaomiTokenplanRegion("JP")).toBe("sgp");
      expect(mapCountryToXiaomiTokenplanRegion("")).toBe("sgp");
      expect(mapCountryToXiaomiTokenplanRegion(null)).toBe("sgp");
    });
  });

  describe("getEgressRegion fallback chain", () => {
    it("succeeds with first provider (ip.sb)", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.ip.sb/geoip") {
          return {
            ok: true,
            json: async () => ({
              country_code: "CN",
              country: "China",
              ip: "1.2.3.4",
            }),
          };
        }
        return { ok: false, status: 500 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toEqual({
        countryCode: "CN",
        country: "China",
        ip: "1.2.3.4",
        source: "ip.sb",
        recommendedRegions: {
          "xiaomi-tokenplan": "cn",
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Cache hit
      const cached = await getEgressRegion({ fetchFn: mockFetch });
      expect(cached).toEqual(res);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("falls back to second provider (ipwho.is) when first fails", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.ip.sb/geoip") {
          throw new Error("Timeout");
        }
        if (url === "https://ipwho.is/") {
          return {
            ok: true,
            json: async () => ({
              success: true,
              country_code: "NL",
              country: "Netherlands",
              ip: "5.6.7.8",
            }),
          };
        }
        return { ok: false, status: 500 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toEqual({
        countryCode: "NL",
        country: "Netherlands",
        ip: "5.6.7.8",
        source: "ipwho.is",
        recommendedRegions: {
          "xiaomi-tokenplan": "ams",
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("falls back to third provider (ipapi.is) when first two fail", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.ip.sb/geoip" || url === "https://ipwho.is/") {
          return { ok: false, status: 429 };
        }
        if (url === "https://api.ipapi.is") {
          return {
            ok: true,
            json: async () => ({
              ip: "9.10.11.12",
              location: {
                country_code: "SG",
                country: "Singapore",
              },
            }),
          };
        }
        return { ok: false, status: 500 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toEqual({
        countryCode: "SG",
        country: "Singapore",
        ip: "9.10.11.12",
        source: "ipapi.is",
        recommendedRegions: {
          "xiaomi-tokenplan": "sgp",
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("falls back to fourth provider (internetdata) when the first three fail", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.internetdata.io/myip") {
          return {
            ok: true,
            json: async () => ({
              ip: "13.14.15.16",
              is_bogon: false,
              location: {
                country: "DE",
                country_name: "Germany",
                timezone: "Europe/Berlin",
              },
            }),
          };
        }
        return { ok: false, status: 429 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toEqual({
        countryCode: "DE",
        country: "Germany",
        ip: "13.14.15.16",
        source: "internetdata",
        recommendedRegions: {
          "xiaomi-tokenplan": "ams",
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it("skips internetdata when it has no country (bogon address)", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.internetdata.io/myip") {
          return {
            ok: true,
            json: async () => ({
              ip: "10.0.0.1",
              is_bogon: true,
              location: { country: "", country_name: "" },
            }),
          };
        }
        return { ok: false, status: 500 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(GEOIP_PROVIDERS.length);
    });

    it("falls back to fifth provider (ip2location.io) when the first four fail", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.ip2location.io/") {
          return {
            ok: true,
            json: async () => ({
              ip: "8.8.8.8",
              country_code: "US",
              country_name: "United States of America",
              region_name: "California",
              city_name: "Mountain View",
              time_zone: "-08:00",
              asn: "15169",
              as: "Google LLC",
              is_proxy: false,
            }),
          };
        }
        return { ok: false, status: 429 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toEqual({
        countryCode: "US",
        country: "United States of America",
        ip: "8.8.8.8",
        source: "ip2location.io",
        recommendedRegions: {
          "xiaomi-tokenplan": "sgp",
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it("skips ip2location.io when it answers with an error body", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url) => {
        if (url === "https://api.ip2location.io/") {
          return {
            ok: true,
            json: async () => ({
              error: { error_code: 10000, error_message: "Invalid API key or insufficient query." },
            }),
          };
        }
        return { ok: false, status: 500 };
      });

      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it("sends IP2LOCATION_IO_API_KEY to ip2location.io when it is set", async () => {
      vi.stubEnv("IP2LOCATION_IO_API_KEY", "test-key");
      try {
        const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
        await getEgressRegion({ fetchFn: mockFetch });
        expect(mockFetch).toHaveBeenCalledWith(
          "https://api.ip2location.io/?key=test-key",
          expect.any(Object),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("fails open and returns null when all providers fail", async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error("Network down"));
      const res = await getEgressRegion({ fetchFn: mockFetch });
      expect(res).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(GEOIP_PROVIDERS.length);
    });
  });
});
