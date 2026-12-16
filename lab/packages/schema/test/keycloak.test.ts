import { describe, expect, it } from "vitest";
import { formatDiagnostic, loadLab } from "../src";

const lab = (keycloak: string) => `apiVersion: lab.geeko.me/v1alpha1
kind: Lab
metadata: { name: kc }
spec:
  domain: lab.example.com
  tls: { acme: letsencrypt-staging, email: a@example.com, cloudflare: "{{ secrets.cloudflare.token }}" }
  ssh: { publicKey: "ssh-ed25519 AAAA test", privateKey: "{{ secrets['ssh-key'] }}" }
---
kind: Machine
metadata: { name: box }
spec:
  address: 10.0.0.1
  os: leap-16
  profiles:
    k3s: {}
    cert-manager: {}
    sprouter: {}
    traefik: {}
    keycloak: ${keycloak}
`;
const errors = (keycloak: string) => loadLab({
    labFile: "/test/lab.yaml", labText: lab(keycloak),
    personalConfig: "/test/config.yaml", personalText: "apiVersion: lab.geeko.me/v1alpha1\nkind: PersonalConfig\nmetadata: { name: t }\nspec: {}\n",
}).diagnostics.errors.map(formatDiagnostic);

describe("the keycloak profile", () => {
    it("needs a clientSecret for Rancher's client", () => {
        expect(errors('{ adminPassword: "{{ secrets.kc }}", rancherUrl: "https://rancher.example.com" }'))
            .toContainEqual(expect.stringContaining("clientSecret is required with rancherUrl"));
        expect(errors('{ adminPassword: "{{ secrets.kc }}", rancherUrl: "https://rancher.example.com", clientSecret: "{{ secrets.client }}" }')).toEqual([]);
    });
});
