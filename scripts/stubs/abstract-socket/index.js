'use strict';
// Zaślepka zamiast natywnego modułu abstract-socket (zależność opcjonalna dbus-next).
// dbus-next używa go wyłącznie, gdy adres magistrali sesji ma postać
// `unix:abstract=...`. Współczesne systemy (systemd) używają `unix:path=/run/user/UID/bus`,
// więc MPRIS działa bez niego. Przy adresie abstrakcyjnym MPRIS zgłosi czytelny błąd.
function unsupported() {
  throw new Error('abstract-socket nie jest dostępny w tej wersji NeonPulse (wymagany tylko dla adresów D-Bus unix:abstract=)');
}
module.exports = { connect: unsupported, createConnection: unsupported, createServer: unsupported };
