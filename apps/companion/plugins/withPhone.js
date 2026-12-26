const { withMainApplication, withDangerousMod } = require('expo/config-plugins');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function withPhone(config) {
  config = withMainApplication(config, (mod) => {
    const source = mod.modResults.contents;
    const needle = 'PackageList(this).packages.apply {';
    const insert = 'add(app.plc.phone.PhonePackage())';
    if (!source.includes(needle)) throw Error('Android package list not found');
    if (!source.includes(insert))
      mod.modResults.contents = source.replace(needle, needle + '\n          ' + insert);
    return mod;
  });
  return withDangerousMod(config, [
    'android',
    async (mod) => {
      const dir = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/java/app/plc/phone');
      fs.mkdirSync(dir, { recursive: true });
      for (const file of ['DeviceTls.java', 'PhoneModule.java', 'PhonePackage.java'])
        fs.copyFileSync(path.join(__dirname, 'phone', file), path.join(dir, file));
      return mod;
    },
  ]);
};
