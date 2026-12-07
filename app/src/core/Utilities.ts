// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import CreatorToolsHost, { HostType } from "../app/CreatorToolsHost";
import { FieldValueHumanify } from "../dataform/IField";
import AppServiceProxy from "./AppServiceProxy";
import { IErrorable } from "./IErrorable";
import Log from "./Log";
import * as stableStringify from "json-stable-stringify";

// json-stable-stringify may be exported either as a function (CommonJS) or as a default property
// (ES module interop). Create an alias that resolves to the callable function in either case.
const stableStringifyFunc: (obj: any, options?: any) => string | undefined =
  (stableStringify as any).default ?? (stableStringify as any);

const singleComment = Symbol("singleComment");
const multiComment = Symbol("multiComment");

const javascriptStringTranslations: Map<string, string> = new Map<string, string>();

export const ObjectKeyAvoidTermList = new Set([
  "__proto__",
  "prototype",
  "[[Prototype]]",
  "this",
  "delete",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export default class Utilities {
  static _isDebug?: boolean;
  static _isAppSim?: boolean;
  static defaultEncoding = "UTF-8";
  static replacementChar = 0xfffd;

  /** Render untrusted C0/C1 controls visibly; preserve layout only for already formatted help text. */
  static escapeControlCharacters(text: string, preserveWhitespace = false): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (character) =>
      preserveWhitespace && (character === "\n" || character === "\t")
        ? character
        : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
    );
  }

  // note that if the stringToSplit is well formed, it should return untilCount+1 items items in the string[]
  static splitUntil(stringToSplit: string, splitChar: string, untilCount: number): string[] {
    const results: string[] = [];

    let lastPipe = 0;
    let index = 0;
    let curPipe = stringToSplit.indexOf(splitChar);

    while (curPipe > 0 && index < untilCount) {
      results.push(stringToSplit.substring(lastPipe, curPipe));
      index++;
      lastPipe = curPipe + 1;
      curPipe = stringToSplit.indexOf(splitChar, lastPipe);
    }

    results.push(stringToSplit.substring(lastPipe, stringToSplit.length));

    return results;
  }

  static parseJson(jsonString: string): object | undefined {
    let obj: object | undefined;

    try {
      obj = JSON.parse(jsonString);
    } catch (e) {
      return undefined;
    }

    return obj;
  }

  static isScientificFloat(value: number) {
    // Ensure it's a number (not NaN, not Infinity)
    if (typeof value !== "number" || !isFinite(value)) {
      return false;
    }

    // Convert to string in default format
    const str = value.toString();

    // Match scientific notation pattern: e.g., 1.23e4, -5E-3
    return /^[+-]?\d+(\.\d+)?e[+-]?\d+$/i.test(str);
  }

  static isUsableAsObjectKey(term: string) {
    if (term === undefined || term === null) {
      return false;
    }

    return !ObjectKeyAvoidTermList.has(term);
  }

  /**
   * Returns true if the string looks like a Minecraft localization key
   * (e.g., "pack.name", "pack.description", "skinpack.mypack.name").
   * These are dotted identifiers with no spaces, used as lookup keys
   * in .lang files rather than as user-visible display names.
   */
  static isLikelyLocalizationKey(name: string): boolean {
    if (!name || name.indexOf(" ") >= 0) {
      return false;
    }

    // Must contain at least one dot (e.g., "pack.name")
    // and consist only of word-like characters and dots
    return /^[\w][\w.]*\.[\w][\w.]*$/.test(name);
  }

  static async sleep(ms: number) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  static get isPreview(): boolean {
    return true;
  }

  static get isAppSim(): boolean {
    if (Utilities._isAppSim === undefined) {
      // @ts-ignore
      if (typeof window !== "undefined") {
        // @ts-ignore
        const query = window.location.search.toLowerCase();

        if (query.indexOf("appsim=true") >= 0) {
          Utilities._isAppSim = true;
        } else {
          Utilities._isAppSim = false;
        }
      } else {
        Utilities._isAppSim = false;
      }
    }

    return Utilities._isAppSim;
  }

  static get isDebug(): boolean {
    if (Utilities._isDebug === undefined) {
      if (AppServiceProxy.hasAppService) {
        // @ts-ignore
        if (typeof window !== "undefined") {
          // @ts-ignore
          if (window.location.href.indexOf("localhost") >= 0) {
            Utilities._isDebug = true;
          }
        }

        if (!Utilities._isDebug) {
          Utilities._isDebug = false;
        }
        // @ts-ignore
      } else if (typeof window !== "undefined") {
        // @ts-ignore
        const query = window.location.search.toLowerCase();

        if (query.indexOf("debug=true") >= 0) {
          Utilities._isDebug = true;
        } else {
          Utilities._isDebug = false;
        }
      } else {
        Utilities._isDebug = false;
      }
    }

    return Utilities._isDebug;
  }

  static selectJsonObject(jsonO: object, select: string, ensureObjects?: boolean): object | undefined {
    const selectors = select.split("/");

    for (const selector of selectors) {
      if (selector.length > 0) {
        jsonO = (jsonO as any)[selector];

        if (!jsonO && !ensureObjects) {
          return undefined;
        }
        if (!jsonO && ensureObjects) {
          (jsonO as any)[selector] = {};
          jsonO = (jsonO as any)[selector];
        }
      }
    }

    return jsonO;
  }

  static removeItemInArray(objToRemove: any, stringArr: any[]) {
    const nextArray: any[] = [];

    for (const candStr of stringArr) {
      if (candStr !== objToRemove) {
        nextArray.push(candStr);
      }
    }

    return nextArray;
  }

  static isArrayNonNegative(arr: number[]) {
    for (const val of arr) {
      if (val < 0) {
        return false;
      }
    }

    return true;
  }

  static arrayHasNegativeAndIsNumeric(arr: any[]) {
    let foundNegative = false;
    for (const val of arr) {
      if (typeof val !== "number") {
        return false;
      } else if (val < 0) {
        foundNegative = true;
      }
    }

    return foundNegative;
  }

  static encodeObjectWithSequentialRunLengthEncodeUsingNegative(obj: { [key: string]: any }) {
    for (const key in obj) {
      const val: any = obj[key];
      if (val !== undefined) {
        if (typeof val === "object" && !Array.isArray(val)) {
          this.encodeObjectWithSequentialRunLengthEncodeUsingNegative(val);
        } else if (Array.isArray(val)) {
          let isNumericArray = true;
          for (const arrVal of val) {
            if (typeof arrVal !== "number") {
              isNumericArray = false;
              break;
            }
          }

          if (isNumericArray) {
            obj[key] = this.encodeSequentialRunLengthUsingNegative(val);
          }
        }
      }
    }
  }

  static decodeSequentialRunLengthUsingNegative(arr: number[]) {
    if (this.isArrayNonNegative(arr)) {
      return arr;
    }

    const newArr: number[] = [];

    newArr.push(arr[0]);

    for (let i = 1; i < arr.length; i++) {
      if (arr[i] < 0) {
        let startVal = arr[i - 1];

        for (let j = 0; j < Math.abs(arr[i]); j++) {
          startVal++;

          newArr.push(startVal);
        }
      } else {
        newArr.push(arr[i]);
      }
    }
    return newArr;
  }

  /* Convert a numeric array from:
     [1, 2, 3, 7, 9, 10, 15, 16, 17, 18]
     to a "sequential run length encode", where negative numbers are used to indicate a "run"
     so the above becomes 
     [1, -2, 7, 9, -1, 15, -3]
  */
  static encodeSequentialRunLengthUsingNegative(arr: number[]) {
    if (!this.isArrayNonNegative(arr)) {
      return arr;
    }

    arr.sort();

    const newArr: number[] = [];

    newArr.push(arr[0]);

    let streak = -1;

    for (let i = 1; i < arr.length; i++) {
      if (arr[i] === arr[i - 1] + 1) {
        if (streak < 1) {
          streak = 1;
        } else {
          streak++;
        }
      } else {
        if (streak >= 1) {
          newArr.push(-streak);
          streak = -1;
        }

        newArr.push(arr[i]);
      }
    }

    if (streak >= 1) {
      newArr.push(-streak);
      streak = -1;
    }

    return newArr;
  }

  static trimEllipsis(text: string, length: number) {
    if (text.length > length) {
      text = text.substring(0, length - 1) + "…";
    }

    return text;
  }

  static makeHashFileSafe(hash: string) {
    hash = hash.replace(/\//gi, "-S");
    hash = hash.replace(/\+/gi, "-P");
    hash = hash.replace(/\\/gi, "-B");
    hash = hash.replace(/=/gi, "-E");
    hash = hash.replace(/,/gi, "-C");

    return hash;
  }

  static getSimpleNumeric(num: number | undefined) {
    if (num === undefined) {
      return "";
    }

    if (num < 1000) {
      return num.toString();
    }

    if (num < 1000) {
      return Math.floor(num / 100) / 10 + "k";
    }

    if (num > 1000000) {
      return Math.floor(num / 100000) / 10 + "m";
    }

    return Math.floor(num / 1000) + "k";
  }

  static humanifyJsName(name: string | boolean | number) {
    if (typeof name === "boolean" || typeof name === "number") {
      return name.toString();
    }

    if (name.toLowerCase().indexOf("apis used") >= 0) {
      return name;
    }

    if (name.startsWith("apisUsed")) {
      name = "APIs Used" + name.substring(8);

      return name;
    }

    let retVal = "";

    for (let i = 0; i < name.length; i++) {
      if (i === 0) {
        retVal += name[i].toUpperCase();
      } else {
        if (
          name[i] >= "A" &&
          name[i] <= "Z" &&
          (i === name.length - 1 ||
            i === 0 ||
            ((name[i + 1] < "A" || name[i + 1] > "Z") && (name[i - 1] < "A" || name[i - 1] > "Z")))
        ) {
          retVal += " ";
        }

        retVal += name[i];
      }
    }

    retVal = retVal.replace(/_/gi, " ");

    retVal = retVal.replace("Java Script", "JavaScript");

    return retVal;
  }

  static getTitleFromEnum(categoryEnum: { [name: number]: string }, topicId: number) {
    if (categoryEnum[topicId]) {
      return Utilities.humanifyJsName(categoryEnum[topicId]);
    }

    return "General";
  }

  static humanifyObject(sampVal: any) {
    if (typeof sampVal === "object") {
      sampVal = JSON.stringify(sampVal, null, 2);
    } else {
      sampVal = sampVal.toString();
    }

    sampVal = sampVal.trim();

    if (sampVal.startsWith("[") && sampVal.endsWith("]")) {
      sampVal = sampVal.substring(1, sampVal.length - 1);
      sampVal = sampVal.replace(/"/gi, "");
    }

    if (sampVal.startsWith("{") && sampVal.endsWith("}")) {
      sampVal = sampVal.substring(1, sampVal.length - 1);
    }

    return sampVal;
  }

  static ensureLooksLikeSentence(name: string) {
    if (name.length > 1) {
      if (name[0] >= "a" && name[0] <= "z") {
        name = name[0].toUpperCase() + name.substring(1, name.length);
      }
    }

    if (!name.endsWith(".")) {
      name = name + ".";
    }

    return name;
  }

  static dehumanify(val: string | boolean | number, humanify?: FieldValueHumanify) {
    if (!humanify) {
      return val;
    }

    return Utilities.dehumanifyMinecraftName(val);
  }

  static humanify(val: string | boolean | number | number[] | string[] | object, humanify?: FieldValueHumanify) {
    if (humanify === FieldValueHumanify.none || val === undefined) {
      return val;
    }

    if (humanify === FieldValueHumanify.general) {
      return Utilities.humanifyObject(val);
    }

    if (Array.isArray(val)) {
      let simpleStr = "";

      for (let i = 0; i < val.length; i++) {
        const data = (val as any)[i];

        if (data !== undefined) {
          // if the object looks complicated, just stringify it
          if (typeof data === "object") {
            return JSON.stringify(val);
          }

          if (simpleStr.length > 0) {
            simpleStr += ", ";
          }

          simpleStr += String(i + 1) + ": " + data.toString();
        }
      }

      return simpleStr;
    } else if (typeof val === "object") {
      let simpleStr = "";
      for (const key in val as any) {
        const data = (val as any)[key];

        if (data !== undefined) {
          // if the object looks complicated, just stringify it
          if (typeof data === "object") {
            return JSON.stringify(val);
          }

          if (simpleStr.length > 0) {
            simpleStr += ", ";
          }
          simpleStr += key + ": " + data.toString();
        }
      }

      return simpleStr;
    }

    if (Array.isArray(val)) {
      return val;
    }

    return Utilities.humanifyMinecraftName(val);
  }

  static ensureFirstCharIsUpperCase(name: string) {
    if (name.length > 1) {
      if (name[0] >= "a" && name[0] <= "z") {
        name = name[0].toUpperCase() + name.substring(1, name.length);
      }
    }
    return name;
  }

  static ensureFirstCharIsLowerCase(name: string) {
    if (name.length > 1) {
      if (name[0] >= "A" && name[0] <= "Z") {
        name = name[0].toLowerCase() + name.substring(1, name.length);
      }
    }
    return name;
  }

  static humanifyString(val: string, humanify?: FieldValueHumanify) {
    if (!humanify || val === undefined) {
      return val;
    }

    if (humanify === FieldValueHumanify.general) {
      return Utilities.humanifyObject(val).toString();
    }

    return Utilities.humanifyMinecraftName(val) as string;
  }

  static getHumanifiedObjectNameNoSpaces(name: string | boolean | number) {
    name = Utilities.getHumanifiedObjectName(name);
    name = name.replace(/ /gi, "");

    return name;
  }

  static getHumanifiedObjectName(name: string | boolean | number) {
    if (typeof name !== "string") {
      name = name.toString();
    }

    let firstColon = name.indexOf(":");

    if (firstColon >= 0) {
      name = name.substring(firstColon + 1);
    }

    name = Utilities.humanifyMinecraftName(name);

    return name;
  }

  static replaceAllCaseInsensitive(str: string, find: string, replace: string) {
    find = find.toLowerCase();
    let strLower = str.toLowerCase();

    let start = strLower.indexOf(find);

    while (start >= 0) {
      str = str.substring(0, start) + replace + str.substring(start + find.length);
      strLower = str.toLowerCase();
      start = strLower.indexOf(find, start + replace.length);
    }

    return str;
  }

  static addCommasToNumber(num: number): string {
    if (typeof num !== "number" || isNaN(num)) {
      return num.toString();
    }

    // Handle negative numbers
    const isNegative = num < 0;
    const absoluteNum = Math.abs(num);

    // Split into integer and decimal parts
    const parts = absoluteNum.toString().split(".");
    const integerPart = parts[0];
    const decimalPart = parts[1];

    // Add commas to integer part
    const formattedInteger = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

    // Reconstruct the number
    let result = formattedInteger;
    if (decimalPart) {
      result += "." + decimalPart;
    }

    return isNegative ? "-" + result : result;
  }

  /**
   * Format a byte count as a human-readable string ("0 B", "1.5 KB",
   * "2.3 MB", "4 GB"). Uses binary (1024) units. Sub-1024 values are
   * rendered as integer bytes; values below 10 in their target unit
   * keep one decimal of precision; larger values are rounded to an
   * integer to keep the string compact (e.g. for narrow sidebar columns).
   */
  static formatByteSize(totalBytes: number): string {
    if (!Number.isFinite(totalBytes) || totalBytes < 0) {
      return "0 B";
    }
    if (totalBytes < 1024) {
      return totalBytes + " B";
    }
    const units = ["KB", "MB", "GB"];
    let value = totalBytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex++;
    }
    const display = value < 10 ? value.toFixed(1) : Math.round(value).toString();
    return display + " " + units[unitIndex];
  }

  static sanitizeJavascriptName(name: string) {
    name = name.trim();

    name = name.replace(/</gi, "LessThan");
    name = name.replace(/>/gi, "GreaterThan");
    name = name.replace(/=/gi, "Equals");
    name = name.replace(/!/gi, "Not");
    name = name.replace(/\+/gi, "Plus");
    name = name.replace(/[,\-\.' \[\]\(\)\{\}<>\*\"\?\\\|#]/gi, "");

    if (name.length > 0 && name[0] >= "0" && name[0] <= "9") {
      name = "_" + name;
    }

    return name;
  }

  static wrapJavascriptNameIfNeeded(name: string, capitalizeFirst?: boolean) {
    let trimName = name.trim();

    trimName = trimName.replace(/[\+]/gi, "");

    if (trimName.startsWith('"') && trimName.endsWith('"')) {
      return trimName;
    }

    let needsWrap = false;

    trimName = this.sanitizeJavascriptName(trimName);

    for (let i = 0; i < trimName.length; i++) {
      if (
        trimName[i] === " " ||
        trimName[i] === ":" ||
        trimName[i] === "," ||
        trimName[i] === "(" ||
        trimName[i] === ")" ||
        trimName[i] === "." ||
        trimName[i] === "*" ||
        trimName[i] === '"' ||
        trimName[i] === "'" ||
        trimName[i] === "-" ||
        trimName[i] === "#" ||
        trimName[i] === "[" ||
        trimName[i] === "]"
      ) {
        needsWrap = true;
      }
    }

    if (needsWrap) {
      trimName = '"' + trimName + '"';
    }

    return trimName;
  }

  static javascriptifyName(name: string, capitalizeFirst?: boolean) {
    let trimName = name.trim();

    // Preserve single-character names if they are valid identifiers or special tokens like "#" (mcfunction comments)
    if (trimName.length === 1 && /[a-zA-Z0-9_$#]/.test(trimName)) {
      return trimName;
    }

    let retVal = "";
    let capitalizeNext = capitalizeFirst === true;

    for (let i = 0; i < trimName.length; i++) {
      if (
        trimName[i] === " " ||
        trimName[i] === "_" ||
        trimName[i] === ":" ||
        trimName[i] === "," ||
        trimName[i] === "(" ||
        trimName[i] === ")" ||
        trimName[i] === "." ||
        trimName[i] === '"' ||
        trimName[i] === "'" ||
        trimName[i] === "+" ||
        trimName[i] === "-" ||
        trimName[i] === "#" ||
        trimName[i] === "[" ||
        trimName[i] === "]"
      ) {
        capitalizeNext = true;
      } else {
        if (capitalizeNext) {
          retVal += trimName[i].toUpperCase();

          capitalizeNext = false;
        } else {
          retVal += trimName[i];
        }
      }
    }

    retVal = this.sanitizeJavascriptName(retVal);

    return retVal;
  }

  static humanifyMinecraftNameRemoveNamespaces(name: string) {
    const firstPeriod = name.indexOf(".");

    if (firstPeriod >= 0) {
      name = name.substring(firstPeriod + 1);
    }

    const firstColon = name.indexOf(":");
    if (firstColon >= 0) {
      name = name.substring(firstColon + 1);
    }

    name = Utilities.humanifyMinecraftName(name);

    return name;
  }

  static consistentStringifyTrimmed(value: any): string {
    const retVal = stableStringifyFunc(value);

    if (retVal === undefined || retVal === null) {
      return "";
    }

    return retVal;
  }

  static consistentStringify(value: any): string {
    const retVal = stableStringifyFunc(value, {
      space: 2,
    });

    if (retVal === undefined || retVal === null) {
      return "";
    }

    return retVal;
  }

  static humanifyMinecraftName(name: string | boolean | number | undefined | null, doNotReverse?: boolean) {
    if (name === undefined || name === null) {
      return "";
    }

    if (typeof name === "boolean" || typeof name === "number") {
      return name.toString();
    }

    if (name.endsWith(".behavior")) {
      name = name.substring(0, name.length - 9);
    } else if (name.endsWith(".geo")) {
      name = name.substring(0, name.length - 4);
    } else if (name.endsWith(".entity")) {
      name = name.substring(0, name.length - 7);
    }

    name = name.replace("breeds_with.", "");
    name = name.replace("interactions.", "");
    name = name.replace("name_actions.", "");
    name = name.replace("tempt.", "");
    name = name.replace("triggers.", "");
    name = name.replace("math.", "");
    name = name.replace("query.", "");
    name = name.replace(" on_", " ");

    let parenStart = name.indexOf(" (");

    let parenEnd = name.indexOf(")");

    if (parenStart > 0 && parenEnd > parenStart) {
      name = name.substring(0, parenStart) + name.substring(parenEnd + 1);
    }

    name = name.replace(/`/gi, "");

    if (name.startsWith("on_")) {
      name = name.substring(3, name.length);
    }

    const colon = name.indexOf(":");

    if (colon >= 0 && name.substring(0, colon) === "minecraft") {
      name = name.substring(colon + 1);
    }

    const leftBracket = name.indexOf("[");
    const rightBracket = name.indexOf("]");

    if (leftBracket >= 0 && rightBracket > leftBracket) {
      name = name.substring(0, leftBracket) + name.substring(rightBracket + 1);
    }

    if (name.endsWith(".")) {
      name = name.substring(0, name.length - 1);
    }

    name = name.replace(/[_]/gi, " ");

    if (name.endsWith("_bit")) {
      name = name.substring(0, name.length - 4);
    }

    name = name.replace(/::/gi, " ");
    name = name.replace(/:/gi, " ");

    name = name.replace("SharedTypes ", "");

    if (name.startsWith("Struct ") || name.startsWith("struct ")) {
      name = name.substring(7);
    }

    if ((name.startsWith("Enum ") || name.startsWith("enum ")) && name.indexOf("num_property") < 0) {
      name = name.substring(5);
    }

    const lastPeriod = name.indexOf(".");

    if (doNotReverse) {
      if (lastPeriod >= 4) {
        name = name.substring(0, lastPeriod) + ": " + name.substring(lastPeriod + 1);
      }
    } else {
      if (lastPeriod >= 4) {
        name = name.substring(lastPeriod + 1) + " " + name.substring(0, lastPeriod);
      }
    }

    /*
    if (name.length > 1) {
      if (name[0] >= "a" && name[0] <= "z") {
        name = name[0].toUpperCase() + name.substring(1, name.length);
      }
    }*/

    let lastCharWasSpace = false;

    for (let i = 0; i < name.length; i++) {
      if (name[i] === " ") {
        lastCharWasSpace = true;
      } else {
        if (
          (lastCharWasSpace || i === 0) &&
          name[i] >= "a" &&
          name[i] <= "z" &&
          (i === name.length - 1 || (name[i + 1] >= "a" && name[i] <= "z"))
        ) {
          name = name.substring(0, i) + name[i].toUpperCase() + name.substring(i + 1);
        }
        lastCharWasSpace = false;
      }
    }

    name = name.trim();

    return name;
  }

  static lowerCaseStartOfString(name: string) {
    if (name.length <= 0) {
      return name;
    }

    if (name.length <= 1) {
      return name.toLowerCase();
    }

    if (name.startsWith("APIs")) {
      return "apis" + name.substring(4);
    }

    if (name.startsWith("PNGJPG")) {
      return "pngjpg" + name.substring(6);
    }

    if (name.startsWith("TGA")) {
      return "tga" + name.substring(3);
    }

    if (name.charAt(1) < "A" || name.charAt(1) > "Z") {
      return name.charAt(0).toLowerCase() + name.substring(1);
    }

    return name;
  }

  static convertToJsonKey(name: string) {
    if (!name) {
      return name;
    }

    const cache = javascriptStringTranslations.get(name);

    if (cache) {
      return cache;
    }

    let val = Utilities.lowerCaseStartOfString(Utilities.javascriptifyName(name, false));

    javascriptStringTranslations.set(name, val);

    return val;
  }

  static dehumanifyMinecraftName(name: string | boolean | number) {
    if (!name || typeof name === "boolean" || typeof name === "number") {
      return name;
    }

    // if this is already a technical name, return;
    if (name.indexOf(":") >= 0) {
      return name;
    }

    name = name.toLowerCase();

    name = name.replace(/ /gi, "_");
    name = "minecraft:" + name;

    return name;
  }

  static stringFormat(templateString: string, ...vals: any[]) {
    var args = arguments;
    return arguments[0].replace(/{(\d+)}/g, function (content: any, interior: string) {
      try {
        const num = parseInt(interior);

        if (!isNaN(num)) {
          return args[num + 1] !== undefined ? args[num + 1] : content;
        }
      } catch (e) {}

      return content;
    });
  }

  static convertToHexString(byteArray: number[]) {
    return Array.from(byteArray, function (byte) {
      return ("0" + (byte & 0xff).toString(16)).slice(-2);
    }).join("");
  }

  static countSignificantLines(content: string) {
    if (content.length <= 0) {
      return 0;
    }
    let lineCount = 1;
    let curStart = 0;
    let nextNewline = content.indexOf("\n");

    while (nextNewline >= curStart) {
      let curContent = content.substring(curStart, nextNewline).trim();

      if (curContent.length > 1) {
        lineCount++;
      }
      curStart = nextNewline + 1;
      nextNewline = content.indexOf("\n", curStart);
    }

    return lineCount;
  }

  /**
   * Wraps a promise with a timeout. If the promise does not settle within
   * `timeoutMs` milliseconds, the returned promise rejects with an error.
   * The original promise is NOT cancelled (JavaScript has no cancellation
   * primitive), but callers can safely move on.
   */
  static withTimeout<T>(promise: Promise<T>, timeoutMs: number, label?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Operation timed out after ${timeoutMs}ms` + (label ? `: ${label}` : "")));
      }, timeoutMs);

      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  static stripLinesContaining(content: string, lineContains: string) {
    let i = content.indexOf(lineContains);

    while (i >= 0) {
      let prevNewLine = content.lastIndexOf("\n", i);
      if (prevNewLine < 0) {
        prevNewLine = 0;
      }

      let nextNewLine = content.indexOf("\n", i);

      if (nextNewLine < 0) {
        nextNewLine = content.length;
      }

      content = content.substring(0, prevNewLine) + content.substring(nextNewLine + 1, content.length);

      i = content.indexOf(lineContains, prevNewLine);
    }

    return content;
  }

  static stripWithoutWhitespace = () => "";
  static stripWithWhitespace = (str: string, start: number | undefined, end: number | undefined) =>
    str.slice(start, end).replace(/\S/g, " ");

  static replaceJsonValue(jsonContent: string, attributeName: string, newValue: string) {
    let nextAttribute = jsonContent.indexOf('"' + attributeName + '":');

    while (nextAttribute >= 0) {
      const subsequentOpenQuote = jsonContent.indexOf('"', nextAttribute + attributeName.length + 3);

      if (
        subsequentOpenQuote > nextAttribute + attributeName.length + 2 &&
        subsequentOpenQuote < nextAttribute + attributeName.length + 7
      ) {
        const subsequentEndQuote = jsonContent.indexOf('"', subsequentOpenQuote + 1);

        if (subsequentEndQuote > subsequentOpenQuote) {
          jsonContent =
            jsonContent.substring(0, subsequentOpenQuote + 1) + newValue + jsonContent.substring(subsequentEndQuote);
        }
      }

      nextAttribute = jsonContent.indexOf('"' + attributeName + '":', nextAttribute + attributeName.length + 2);
    }

    return jsonContent;
  }

  public static makeJsonVersionAgnostic(jsonContent: string) {
    jsonContent = Utilities.replaceJsonValue(jsonContent, "generatorVersion", "TESTSUB");
    jsonContent = Utilities.replaceJsonValue(jsonContent, "uuid", "TESTSUB");

    return jsonContent;
  }

  static isEscaped(jsonString: string, quotePosition: number) {
    let index = quotePosition - 1;
    let backslashCount = 0;

    while (jsonString[index] === "\\") {
      index -= 1;
      backslashCount += 1;
    }

    return Boolean(backslashCount % 2);
  }

  static staticCompare(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  static fixJsonContent(jsonString: string, { whitespace = true, trailingCommas = false } = {}) {
    if (typeof jsonString !== "string") {
      throw new TypeError(`Expected argument \`jsonString\` to be a \`string\`, got \`${typeof jsonString}\``);
    }

    jsonString = jsonString.trim();

    const strip = whitespace ? Utilities.stripWithWhitespace : Utilities.stripWithoutWhitespace;

    let isInsideString = false;
    let isInsideComment: boolean | symbol = false;
    let offset = 0;
    let buffer = "";
    let result = "";
    let commaIndex = -1;

    for (let index = 0; index < jsonString.length; index++) {
      const currentCharacter = jsonString[index];
      const nextCharacter = jsonString[index + 1];

      if (!isInsideComment && currentCharacter === '"') {
        // Enter or exit string
        const escaped = Utilities.isEscaped(jsonString, index);
        if (!escaped) {
          isInsideString = !isInsideString;
        }
      }

      if (isInsideString) {
        // fix control characters inside of strings, if they exist
        if (currentCharacter === "\r" || currentCharacter === "\n" || currentCharacter === "\t") {
          jsonString = jsonString.substring(0, index) + " " + jsonString.substring(index + 1);
        }
        continue;
      }

      if (!isInsideComment && currentCharacter + nextCharacter === "//") {
        // Enter single-line comment
        buffer += jsonString.slice(offset, index);
        offset = index;
        isInsideComment = singleComment;
        index++;
      } else if (isInsideComment === singleComment && currentCharacter + nextCharacter === "\r\n") {
        // Exit single-line comment via \r\n
        index++;
        isInsideComment = false;
        buffer += strip(jsonString, offset, index);
        offset = index;
        continue;
      } else if (isInsideComment === singleComment && currentCharacter === "\n") {
        // Exit single-line comment via \n
        isInsideComment = false;
        buffer += strip(jsonString, offset, index);
        offset = index;
      } else if (!isInsideComment && currentCharacter + nextCharacter === "/*") {
        // Enter multiline comment
        buffer += jsonString.slice(offset, index);
        offset = index;
        isInsideComment = multiComment;
        index++;
        continue;
      } else if (isInsideComment === multiComment && currentCharacter + nextCharacter === "*/") {
        // Exit multiline comment
        index++;
        isInsideComment = false;
        buffer += strip(jsonString, offset, index + 1);
        offset = index + 1;
        continue;
      } else if (trailingCommas && !isInsideComment) {
        if (commaIndex !== -1) {
          if (currentCharacter === "}" || currentCharacter === "]") {
            // Strip trailing comma
            buffer += jsonString.slice(offset, index);
            result += strip(buffer, 0, 1) + buffer.slice(1);
            buffer = "";
            offset = index;
            commaIndex = -1;
          } else if (
            currentCharacter !== " " &&
            currentCharacter !== "\t" &&
            currentCharacter !== "\r" &&
            currentCharacter !== "\n"
          ) {
            // Hit non-whitespace following a comma; comma is not trailing
            buffer += jsonString.slice(offset, index);
            offset = index;
            commaIndex = -1;
          }
        } else if (currentCharacter === ",") {
          // Flush buffer prior to this point, and save new comma index
          result += buffer + jsonString.slice(offset, index);
          buffer = "";
          offset = index;
          commaIndex = index;
        }
      }
    }

    let results =
      result +
      buffer +
      (isInsideComment ? strip(jsonString.slice(offset), undefined, undefined) : jsonString.slice(offset));

    results = results.replace(/,(\s*)]/g, "]"); // ["a", "b", ] => ["a", "b"]
    results = results.replace(/,(\s*)}/g, "}"); // { "foo": "bar", } => { "foo": "bar"}

    return results;
  }

  /**
   * Removes each comma that only whitespace and comments separate from a closing ] or }, outside strings and
   * comments, so a string such as "[ ,]" keeps its comma.
   */
  private static removeTrailingCommas(json: string) {
    // Most JSON has no comma followed only by whitespace and then a bracket or a comment.
    if (!/,\s*[\]}/]/.test(json)) {
      return json;
    }

    // The index just past the comment starting at `index`, or `index` when none starts there.
    const skipComment = (index: number) => {
      if (json.startsWith("//", index)) {
        const end = json.indexOf("\n", index);

        return end < 0 ? json.length : end;
      }

      if (json.startsWith("/*", index)) {
        const end = json.indexOf("*/", index + 2);

        return end < 0 ? json.length : end + 2;
      }

      return index;
    };
    let result = "";
    let copiedTo = 0;
    let isInsideString = false;

    for (let index = 0; index < json.length; index++) {
      const character = json[index];

      if (isInsideString) {
        if (character === "\\") {
          index++;
        } else if (character === '"') {
          isInsideString = false;
        }
      } else if (character === '"') {
        isInsideString = true;
      } else if (character === "/") {
        index = Math.max(index, skipComment(index) - 1);
      } else if (character === ",") {
        let next = index + 1;

        while (next < json.length) {
          if (/\s/.test(json[next])) {
            next++;
          } else if (skipComment(next) !== next) {
            next = skipComment(next);
          } else {
            break;
          }
        }

        if (json[next] === "]" || json[next] === "}") {
          result += json.substring(copiedTo, index);
          copiedTo = index + 1;
        }
      }
    }

    return result + json.substring(copiedTo);
  }

  /**
   * Fixes JSON content for use with comment-json parser.
   * Unlike fixJsonContent(), this function:
   * - PRESERVES comments (// and /* *\/)
   * - Fixes trailing commas
   * - Fixes control characters inside strings
   *
   * Use this when you want to parse JSON with comment-json while still
   * handling common JSON issues like trailing commas.
   *
   * @param jsonString The JSON string to fix
   * @returns Fixed JSON string with comments preserved
   */
  static fixJsonContentForCommentJson(jsonString: string): string {
    if (typeof jsonString !== "string") {
      throw new TypeError(`Expected argument \`jsonString\` to be a \`string\`, got \`${typeof jsonString}\``);
    }

    jsonString = jsonString.trim();

    let isInsideString = false;
    let isInsideComment: boolean | symbol = false;

    // First pass: fix control characters inside strings
    for (let index = 0; index < jsonString.length; index++) {
      const currentCharacter = jsonString[index];
      const nextCharacter = jsonString[index + 1];

      if (!isInsideComment && currentCharacter === '"') {
        const escaped = Utilities.isEscaped(jsonString, index);
        if (!escaped) {
          isInsideString = !isInsideString;
        }
      }

      if (isInsideString) {
        // fix control characters inside of strings, if they exist
        if (currentCharacter === "\r" || currentCharacter === "\n" || currentCharacter === "\t") {
          jsonString = jsonString.substring(0, index) + " " + jsonString.substring(index + 1);
        }
        continue;
      }

      // Track comment state so we don't break comment content
      if (!isInsideComment && currentCharacter + nextCharacter === "//") {
        isInsideComment = singleComment;
        index++;
      } else if (
        isInsideComment === singleComment &&
        (currentCharacter === "\n" || currentCharacter + nextCharacter === "\r\n")
      ) {
        isInsideComment = false;
      } else if (!isInsideComment && currentCharacter + nextCharacter === "/*") {
        isInsideComment = multiComment;
        index++;
      } else if (isInsideComment === multiComment && currentCharacter + nextCharacter === "*/") {
        isInsideComment = false;
        index++;
      }
    }

    // Second pass: remove trailing commas (comment-json handles comments, but not trailing commas).
    return Utilities.removeTrailingCommas(jsonString);
  }

  static setIsDebug(boolVal: boolean) {
    Utilities._isDebug = boolVal;
  }

  static getBaseUrl(url: string) {
    if (url.length < 8) {
      return url;
    }

    const slashIndex = url.indexOf("/", 9);

    if (slashIndex < 0) {
      return url;
    }

    return url.substring(0, slashIndex);
  }

  static getDateStr(date: Date) {
    let dateStr = Utilities.frontPadToLength(date.getFullYear(), 4, "0");

    dateStr += Utilities.frontPadToLength(date.getMonth() + 1, 2, "0");
    dateStr += Utilities.frontPadToLength(date.getDate(), 2, "0");
    dateStr += Utilities.frontPadToLength(date.getHours(), 2, "0");
    dateStr += Utilities.frontPadToLength(date.getMinutes(), 2, "0");
    dateStr += Utilities.frontPadToLength(date.getSeconds(), 2, "0");

    return dateStr;
  }

  static getDateFromStr(dateStr: string) {
    if (!Utilities.isNumeric(dateStr) || dateStr.length !== 14) {
      throw new Error("Improperly formatted date string: " + dateStr);
    }

    const year = parseInt(dateStr.substring(0, 4)),
      month = parseInt(dateStr.substring(4, 6)),
      day = parseInt(dateStr.substring(6, 8)),
      hours = parseInt(dateStr.substring(8, 10)),
      minutes = parseInt(dateStr.substring(10, 12)),
      seconds = parseInt(dateStr.substring(12, 14));

    Log.assert(year >= 2022, "Invalid year: " + dateStr);
    Log.assert(month >= 1 && month <= 12, "Invalid month: " + dateStr);
    Log.assert(day >= 0 && day <= 31, "Invalid day: " + dateStr);
    Log.assert(hours >= 0 && hours <= 23, "Invalid hours: " + dateStr);
    Log.assert(minutes >= 0 && minutes <= 59, "Invalid minutes: " + dateStr);
    Log.assert(seconds >= 0 && seconds <= 59, "Invalid seconds: " + dateStr);

    return new Date(year, month - 1, day, hours, minutes, seconds);
  }

  static monthNames: string[] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];

  static monthShortNames: string[] = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];

  static lengthOfDictionary(d: any) {
    let c = 0;

    for (const i in d) {
      if (i) {
        ++c;
      }
    }

    return c;
  }

  static makeSafeForJson(content: string) {
    content = content.replace(/\\/g, "/");
    content = content.replace(/"/gi, "'"); // this isn't the full way to do it, but for now...

    return content;
  }

  static isAlphaNumeric(candidate: string) {
    for (let i = 0; i < candidate.length; i++) {
      const charCode = candidate[i];

      if (
        !(
          (charCode >= "0" && charCode <= "9") ||
          (charCode >= "a" && charCode <= "z") ||
          (charCode >= "A" && charCode <= "Z")
        )
      ) {
        return false;
      }
    }

    return true;
  }

  public static getJsonObject(contents: string): any | undefined {
    let jsonObject = undefined;

    contents = Utilities.fixJsonContent(contents);

    try {
      jsonObject = JSON.parse(contents);
    } catch (e: any) {
      Log.fail("Could not parse JSON: " + e.message);
    }

    return jsonObject;
  }

  static appendErrors(source: IErrorable, add: IErrorable, context?: string) {
    if (!add.isInErrorState) {
      return;
    }

    source.isInErrorState = true;

    if (add.errorMessages) {
      if (source.errorMessages === undefined) {
        source.errorMessages = [];
      }

      for (const err of add.errorMessages) {
        let newContext = undefined;

        if (context) {
          newContext = err.context ? context + ": " + err.context : context;
        } else {
          newContext = err.context;
        }

        source.errorMessages.push({
          message: err.message,
          context: newContext,
        });
      }
    }
  }

  static isNumeric(candidate: string) {
    for (let i = 0; i < candidate.length; i++) {
      const charCode = candidate[i];

      if ((charCode < "0" || charCode > "9") && charCode !== "." && (i > 0 || charCode !== "-")) {
        return false;
      }
    }

    return true;
  }

  static isNumericIsh(candidate: string) {
    for (let i = 0; i < candidate.length; i++) {
      const charCode = candidate[i];

      if (
        (charCode < "0" || charCode > "9") &&
        charCode !== "e" &&
        charCode !== "+" &&
        charCode !== "," &&
        charCode !== "." &&
        charCode !== "-"
      ) {
        return false;
      }
    }

    return true;
  }

  static removeQuotes(candidate: string) {
    candidate = candidate.trim();

    if (candidate.startsWith('"')) {
      candidate = candidate.substring(1);
    } else if (candidate.startsWith('"')) {
      candidate = candidate.substring(0, candidate.length - 1);
    }

    return candidate;
  }

  static normalizeVersionString(candidate: string) {
    candidate = candidate.replace(/v/gi, "").trim();

    candidate = candidate.trim();

    if (candidate.startsWith(".")) {
      candidate = "0" + candidate;
    }

    if (candidate.endsWith(".")) {
      candidate = candidate.substring(0, candidate.length - 1);
    }

    return candidate;
  }

  static isVersionString(candidate: string) {
    for (let i = 0; i < candidate.length; i++) {
      const charCode = candidate[i];

      if ((charCode < "0" || charCode > "9") && charCode !== "." && charCode !== "v") {
        return false;
      }
    }

    return true;
  }

  static isAlpha(candidate: string) {
    for (let i = 0; i < candidate.length; i++) {
      const charCode = candidate[i];

      if (!((charCode >= "a" && charCode <= "z") || (charCode >= "A" && charCode <= "Z"))) {
        return false;
      }
    }

    return true;
  }

  static shallowCloneArray(source: any[]) {
    const newArr: any[] = new Array(source.length);

    for (let i = 0; i < source.length; i++) {
      newArr[i] = source[i];
    }

    return newArr;
  }

  static uint8ArrayToBase64(bytes: Uint8Array) {
    let binary = "";

    const len = bytes.byteLength;

    for (var i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }

    if (
      CreatorToolsHost.isWeb ||
      CreatorToolsHost.hostType === HostType.vsCodeMainWeb ||
      CreatorToolsHost.hostType === HostType.vsCodeWebService
    ) {
      return btoa(binary);
    }

    // See arrayBufferToBase64 below — `Buffer.from(string)` defaults to
    // UTF-8 and will corrupt any byte >= 0x80. Pass the Uint8Array directly.
    return Buffer.from(bytes).toString("base64");
  }

  static arrayBufferToBase64(buffer: ArrayBuffer) {
    let binary = "";
    const bytes = new Uint8Array(buffer);

    const len = bytes.byteLength;

    for (var i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }

    if (
      CreatorToolsHost.isWeb ||
      CreatorToolsHost.hostType === HostType.vsCodeMainWeb ||
      CreatorToolsHost.hostType === HostType.vsCodeWebService
    ) {
      return btoa(binary);
    }

    // IMPORTANT: `Buffer.from(str)` defaults to UTF-8, which corrupts any
    // byte >= 0x80 (turning it into a 0xC3 0xXX two-byte sequence). We've
    // built `binary` via `String.fromCharCode(byte)` so each char already
    // holds a single byte value 0..255 — pass the Uint8Array directly to
    // avoid the UTF-8 round-trip.
    return Buffer.from(bytes).toString("base64");
  }

  static base64ToArrayBuffer(base64buffer: string) {
    const start = base64buffer.indexOf(";base64,");

    if (start > 0 && start < 50) {
      base64buffer = base64buffer.substring(start + 8);
    }

    const binary = atob(base64buffer);

    const arrayBuffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(arrayBuffer);

    const len = binary.length;

    for (var i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return arrayBuffer;
  }

  static base64ToUint8Array(base64buffer: string) {
    const start = base64buffer.indexOf(";base64,");

    if (start > 0 && start < 50) {
      base64buffer = base64buffer.substring(start + 8);
    }

    const binary = atob(base64buffer);

    const arrayBuffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(arrayBuffer);

    const len = binary.length;

    for (var i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
  }

  // UTF8 related string functions adapted from StrangelyTyped/StringView.
  static _utf8ReadChar = function (
    charStruct: { bytesRead: number; charVal: number },
    buf: DataView,
    readPos: number,
    maxBytes: number
  ) {
    const firstByte = buf.getUint8(readPos);

    charStruct.bytesRead = 1;
    charStruct.charVal = 0;

    if (firstByte & 0x80) {
      var numBytes = 0;
      var aByte = firstByte;

      while (aByte & 0x80) {
        numBytes++;
        aByte <<= 1;
      }
      if (numBytes === 1) {
        charStruct.charVal = Utilities.replacementChar;
        return;
      }
      if (numBytes > maxBytes) {
        charStruct.charVal = Utilities.replacementChar;
        return;
      }

      //2 bytes means 3 bits reserved for UTF8 byte encoding, 5 bytes remaining for codepoint, and so on
      charStruct.charVal = firstByte & (0xff >> (numBytes + 1));

      for (var i = 1; i < numBytes; i++) {
        aByte = buf.getUint8(readPos + i);

        //0xC0 should isolate the continuation flag which should be 0x80
        if ((aByte & 0xc0) !== 0x80) {
          // Use Log.verbose instead of console.error - this is expected when parsing binary
          // data that contains non-UTF8 byte sequences (common in NBT files, LevelDB, etc.)
          Log.verbose(
            "UTF-8 read - attempted to read " + numBytes + " byte character, found non-continuation at byte " + i
          );
          charStruct.charVal = Utilities.replacementChar;

          charStruct.bytesRead = 1;
          return;
        }

        charStruct.charVal <<= 6;
        charStruct.charVal |= aByte & 0x3f;

        if (i === 1) {
          const rshift = 8 - (numBytes + 1) - 1;
          if (charStruct.charVal >> rshift === 0) {
            charStruct.charVal = Utilities.replacementChar;
            charStruct.bytesRead = 1;
            return;
          }
        }
        charStruct.bytesRead++;
      }

      if (charStruct.charVal > 0x10ffff) {
        // Use Log.verbose instead of console.error - recoverable issue
        Log.verbose("UTF-8 read - found illegally high code point " + charStruct.charVal);
        charStruct.charVal = Utilities.replacementChar;
        charStruct.bytesRead = 1;
        return;
      }
    } else {
      charStruct.charVal = firstByte;
    }
  };

  static canonicalizeId(id: string) {
    return id.toLowerCase();
  }

  static readStringUTF8(buf: DataView, byteOffset: number, bytesToRead: number) {
    const nullTerm = typeof bytesToRead === "undefined";
    var readPos = byteOffset || 0;

    if (!nullTerm && readPos + bytesToRead > buf.byteLength) {
      throw new Error("Attempted to read " + (readPos + bytesToRead - buf.byteLength) + " bytes past end of buffer");
    }

    var str = "";

    const charStruct: { bytesRead: number; charVal: number } = { bytesRead: 0, charVal: 0 };

    while (readPos < buf.byteLength && (nullTerm || bytesToRead > readPos - byteOffset)) {
      Utilities._utf8ReadChar(
        charStruct,
        buf,
        readPos,
        nullTerm ? buf.byteLength - (readPos + byteOffset) : bytesToRead - (readPos - byteOffset)
      );
      readPos += charStruct.bytesRead;

      if (nullTerm && !charStruct.charVal) {
        break;
      }
      str += String.fromCharCode(charStruct.charVal);
    }
    return {
      str: str,
      byteLength: readPos - byteOffset,
    };
  }

  static readStringASCII(buf: DataView, byteOffset: number, bytesToRead: number) {
    var str = "";
    var byteLength = 0;
    byteOffset = byteOffset || 0;
    var nullTerm = false;

    if (typeof bytesToRead === "undefined") {
      nullTerm = true;
      bytesToRead = buf.byteLength - buf.byteOffset;
    }

    var charCode;

    for (var i = 0; i < bytesToRead; i++) {
      charCode = buf.getUint8(i + byteOffset);
      if (charCode === 0 && nullTerm) {
        break;
      }

      str += String.fromCharCode(charCode);
      byteLength++;
    }

    return {
      str: str,
      byteLength: byteLength + (nullTerm ? 1 : 0),
    };
  }

  static readStringASCIIBuffer(buf: Uint8Array, byteOffset: number, bytesToRead: number) {
    var str = "";

    byteOffset = byteOffset || 0;

    var nullTerm = false;

    if (typeof bytesToRead === "undefined") {
      nullTerm = true;
      bytesToRead = buf.byteLength - buf.byteOffset;
    }

    var charCode;

    for (var i = 0; i < bytesToRead; i++) {
      charCode = buf[i + byteOffset];
      if (charCode === 0 && nullTerm) {
        break;
      }

      str += String.fromCharCode(charCode);
    }

    return str;
  }

  static _createUtf8Char(charCode: number, arr: number[]) {
    if (charCode < 0x80) {
      arr.push(charCode);
    } else {
      const limits = [0x7f, 0x07ff, 0xffff, 0x1fffff];
      let i = 0;

      while (true) {
        i++;

        if (i === limits.length) {
          Utilities._createUtf8Char(Utilities.replacementChar, arr);

          return;
        }

        if (charCode <= limits[i]) {
          i += 1;

          var aByte = 0;
          var j;

          for (j = 0; j < i; j++) {
            aByte <<= 1;
            aByte |= 1;
          }

          aByte <<= 8 - i;

          aByte |= charCode >> (6 * (i - 1));
          arr.push(aByte);

          for (j = 1; j < i; j++) {
            aByte = 0x80;

            aByte |= (charCode >> (6 * (i - (j + 1)))) & 0xbf;
            arr.push(aByte);
          }

          return;
        }
      }
    }
  }

  static convertStringToBytes(str: string, encoding: string) {
    if (encoding === "UTF-8") {
      const arr: number[] = [];

      for (let i = 0; i < str.length; i++) {
        Utilities._createUtf8Char(str.charCodeAt(i), arr);
      }

      return arr;
    } else if (encoding === "ASCII") {
      const arr = [];

      for (let i = 0; i < str.length; i++) {
        let chr = str.charCodeAt(i);

        if (chr > 255) {
          chr = "?".charCodeAt(0);
        }

        arr.push(chr);
      }

      return arr;
    }

    throw new Error();
  }

  static ensureNotStartsWithSlash(pathSegment: string) {
    while (pathSegment.startsWith("/")) {
      pathSegment = pathSegment.substring(1);
    }

    return pathSegment;
  }

  static ensureStartsWithSlash(pathSegment: string) {
    if (!pathSegment.startsWith("/")) {
      pathSegment = "/" + pathSegment;
    }

    return pathSegment;
  }

  static ensureEndsWithSlash(pathSegment: string) {
    if (!pathSegment.endsWith("/")) {
      pathSegment += "/";
    }

    return pathSegment;
  }

  static ensureNotEndsWithSlash(pathSegment: string) {
    while (pathSegment.length > 0 && pathSegment.endsWith("/")) {
      pathSegment = pathSegment.substring(0, pathSegment.length - 1);
    }

    return pathSegment;
  }

  static ensureStartsWithBackSlash(pathSegment: string) {
    if (!pathSegment.startsWith("\\")) {
      pathSegment = "\\" + pathSegment;
    }

    return pathSegment;
  }

  static ensureEndsWithBackSlash(pathSegment: string) {
    if (!pathSegment.endsWith("\\")) {
      pathSegment += "\\";
    }

    return pathSegment;
  }

  static replaceAll(content: string, fromToken: string, toToken: string) {
    let nextIndex = content.indexOf(fromToken);

    while (nextIndex >= 0) {
      content = content.substring(0, nextIndex) + toToken + content.substring(nextIndex + fromToken.length);

      nextIndex = content.indexOf(fromToken, nextIndex + toToken.length);
    }

    return content;
  }

  static replaceAllExceptInLines(content: string, fromToken: string, toToken: string, exceptInLinesWith: string[]) {
    let nextIndex = content.indexOf(fromToken);

    while (nextIndex >= 0) {
      let doReplace = true;

      let previousNewLine = content.lastIndexOf("\n", nextIndex);
      if (previousNewLine >= 0) {
        const previousPreviousNewLine = content.lastIndexOf("\n", previousNewLine - 1);

        if (previousPreviousNewLine >= 0) {
          previousNewLine = previousPreviousNewLine;
        }

        const lineSegment = content.substring(previousNewLine, nextIndex);
        for (const exceptIn of exceptInLinesWith) {
          if (lineSegment.indexOf(exceptIn) > 0) {
            doReplace = false;
          }
        }
      }

      if (doReplace) {
        content = content.substring(0, nextIndex) + toToken + content.substring(nextIndex + fromToken.length);

        nextIndex = content.indexOf(fromToken, nextIndex + toToken.length);
      } else {
        nextIndex = content.indexOf(fromToken, nextIndex + 1);
      }
    }

    return content;
  }
  static createRandomId(length: number) {
    let id = "";

    for (let i = 0; i < length; i++) {
      const main = Math.random() * 6;

      if (main < 1) {
        id += String.fromCharCode(Math.floor(Math.random() * 10) + 48);
      } else if (main < 4) {
        id += String.fromCharCode(Math.floor(Math.random() * 26) + 65);
      } else {
        id += String.fromCharCode(Math.floor(Math.random() * 26) + 97);
      }
    }

    return id;
  }

  static createRandomLowerId(length: number) {
    let id = "";

    for (let i = 0; i < length; i++) {
      const main = Math.random() * 4;

      if (main < 1) {
        id += String.fromCharCode(Math.floor(Math.random() * 10) + 48);
      } else {
        id += String.fromCharCode(Math.floor(Math.random() * 26) + 97);
      }
    }

    return id;
  }

  static canonicalizeUuid(uuidString: string) {
    return uuidString.trim().toLowerCase();
  }

  static isValidUuid(uuidString: string) {
    return uuidString.length === 36;
  }

  static uuidEqual(uuidStringA: string, uuidStringB: string) {
    return Utilities.canonicalizeId(uuidStringA) === Utilities.canonicalizeId(uuidStringB);
  }

  static createUuid() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      let val = CreatorToolsHost.generateCryptoRandomNumber(16);

      const r = val | 0,
        v = c === "x" ? r : (r & 0x3) | 0x8;

      return v.toString(16);
    });
  }

  static uint8ArraysAreEqual(arrayA: Uint8Array, arrayB: Uint8Array) {
    if (arrayA.length !== arrayB.length) {
      return false;
    }

    for (let i = 0; i < arrayA.length; i++) {
      if (arrayA[i] !== arrayB[i]) {
        return false;
      }
    }

    return true;
  }

  static throwIfUint8ArraysNotEqual(arrayA: Uint8Array, arrayB: Uint8Array) {
    if (arrayA.length !== arrayB.length) {
      throw new Error("Arrays are of mismatched length.");
    }

    for (let i = 0; i < arrayA.length; i++) {
      if (arrayA[i] !== arrayB[i]) {
        throw new Error("Mismatch at position " + i + " value A: " + arrayA[i] + " value B:" + arrayB[i]);
      }
    }
  }

  static getString(view: DataView, byteOffset: number, byteLength: number, encoding?: string) {
    if (encoding === "UTF8" || encoding === undefined) {
      const result = Utilities.readStringUTF8(view, byteOffset, byteLength);
      Log.assert(result.byteLength === byteLength, "UTGS");
      return result.str;
    } else if (encoding === "ASCII") {
      const result = Utilities.readStringASCII(view, byteOffset, byteLength);

      return result.str;
    }

    return undefined;
  }

  static getSimpleString(str: string) {
    str = str.trim();
    str = str.replace(/ /gi, "");
    str = str.replace(/=/gi, "");
    str = str.replace(/\?/gi, "");

    return str;
  }

  static getAsciiString(view: DataView, byteOffset: number, byteLength: number, encoding?: string) {
    const result = Utilities.readStringASCII(view, byteOffset, byteLength);

    return result.str;
  }

  static getAsciiStringFromBytes(bytes: number[]) {
    let str = "";
    for (let i = 0; i < bytes.length; i++) {
      str += String.fromCharCode(bytes[i]);
    }

    return str;
  }

  static getAsciiStringFromUint8Array(bytes: Uint8Array) {
    let str = "";

    for (let i = 0; i < bytes.length; i++) {
      str += String.fromCharCode(bytes[i]);
    }

    return str;
  }

  static writeString(view: DataView, byteOffset: number, value: string, encoding: string) {
    const arr = Utilities.convertStringToBytes(value, encoding);

    if (arr === undefined) {
      return byteOffset;
    }

    let i = 0;

    for (i = 0; i < arr.length && byteOffset + i < view.byteLength; i++) {
      view.setUint8(byteOffset + i, arr[i]);
    }

    return byteOffset + i;
  }

  static frontPadToLength(val: string | number, length: number, pad: string): string {
    val = val + "";

    while (val.length < length) {
      val = pad + val;
    }

    return val;
  }

  static getShortYear(year: number) {
    let short = year + ""; // cast to string

    if (short.length === 4) {
      short = short.substring(2, 4);
    }

    return short;
  }

  static getFriendlySummaryHoursMinutesSeconds(date: Date | null) {
    if (!date) {
      return "";
    }

    return Utilities.getFriendlySummaryHoursMinutes(date) + ":" + Utilities.frontPadToLength(date.getSeconds(), 2, "0");
  }

  static getFriendlySummaryHoursMinutes(date: Date | null) {
    if (!date) {
      return "";
    }

    let hours = date.getHours() % 12;

    if (hours === 0) {
      hours = 12;
    }

    return Utilities.frontPadToLength(hours, 2, "0") + ":" + Utilities.frontPadToLength(date.getMinutes(), 2, "0");
  }

  static getFriendlySummary(date: Date) {
    if (date === undefined || !(date instanceof Date)) {
      Log.fail("Empty/wrong-typed date passed in.");
    }

    let returnValue = this.monthShortNames[date.getMonth()] + " " + Utilities.frontPadToLength(date.getDate(), 2, "0");

    const now = new Date();

    if (date.getFullYear() !== now.getFullYear()) {
      returnValue += " " + this.getShortYear(date.getFullYear());
    } else {
      returnValue += " " + this.getFriendlySummaryHoursMinutes(date);
    }

    return returnValue;
  }

  static getFriendlySummarySeconds(date: Date) {
    if (date === undefined || !(date instanceof Date)) {
      Log.fail("Empty/wrong-typed date passed in.");
    }

    return (
      this.monthShortNames[date.getMonth()] +
      " " +
      Utilities.frontPadToLength(date.getDate(), 2, "0") +
      " " +
      this.getShortYear(date.getFullYear()) +
      " " +
      Utilities.frontPadToLength(date.getHours(), 2, "0") +
      Utilities.frontPadToLength(date.getMinutes(), 2, "0") +
      "." +
      Utilities.frontPadToLength(date.getSeconds(), 2, "0")
    );
  }

  static getFileFriendlySummarySeconds(date: Date) {
    if (date === undefined || !(date instanceof Date)) {
      Log.fail("Empty/wrong-typed date passed in.");
    }

    return (
      Utilities.frontPadToLength(date.getMonth() + 1, 2, "0") +
      "-" +
      Utilities.frontPadToLength(date.getDate(), 2, "0") +
      "-" +
      Utilities.frontPadToLength(date.getHours(), 2, "0") +
      Utilities.frontPadToLength(date.getMinutes(), 2, "0") +
      Utilities.frontPadToLength(date.getSeconds(), 2, "0")
    );
  }

  static getDateSummary(date: Date) {
    return (
      date.getMonth() +
      1 +
      "." +
      date.getDate() +
      "." +
      (date.getFullYear() - 2000) +
      "." +
      date.getHours() +
      "." +
      date.getMinutes() +
      "." +
      date.getSeconds()
    );
  }

  static countChar(source: string, find: string) {
    let count = 0;

    let index = source.indexOf(find);

    while (index >= 0) {
      count++;

      index = source.indexOf(find, index + find.length);
    }

    return count;
  }

  static isString(obj: any) {
    return typeof obj == "string";
  }

  static isNullOrUndefined<T>(object: T | undefined | null): object is T {
    return (object as T) === undefined || (object as T) === null;
  }
}
