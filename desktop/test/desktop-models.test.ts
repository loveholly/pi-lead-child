import {expect,it} from "vitest";
import { defaultDesktopModel } from "../src/managed-client.js";
it("prefers the local default and preserves a deliberate remote choice across reconnects",()=>{
  const grant={source:"gateway" as const,model:"cloud/default"};
  const local=["private/other","private/default"];
  expect(defaultDesktopModel(local, "private/default",grant)).toEqual({source:"local",model:"private/default"});
  expect(defaultDesktopModel([],null,grant)).toEqual(grant);
  expect(defaultDesktopModel(local,null,grant,grant)).toEqual(grant);
});
