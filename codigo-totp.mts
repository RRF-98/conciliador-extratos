// Utilitario de teste manual: imprime o codigo TOTP atual de uma conta.
// Le o segredo cifrado do banco e decifra com ENCRYPTION_KEY do .env.
// Uso: npx tsx codigo-totp.mts email@da.conta
import { decifrar } from "./src/crypto/aead.js";
import { codigoTotp, passoAtual } from "./src/crypto/totp.js";
import { desconectarPrisma, getPrisma } from "./src/db/prisma.js";

const email = process.argv[2];
if (email === undefined) throw new Error("uso: npx tsx codigo-totp.mts <email>");

const usuario = await getPrisma().user.findUniqueOrThrow({
  where: { email: email.toLowerCase() },
  select: { totpSecretCifrado: true },
});

if (usuario.totpSecretCifrado === null) throw new Error("conta sem segredo TOTP");

console.log(codigoTotp(decifrar(Buffer.from(usuario.totpSecretCifrado)), passoAtual()));
await desconectarPrisma();
