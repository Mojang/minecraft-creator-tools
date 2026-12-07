/**
 * The form editor's control for `intRange` and `floatRange` fields: "Random number between [min] and [max]".
 *
 * Range values come in several JSON shapes ([min, max], { min, max }, { range_min, range_max }, or one number).
 * dataform/RangeValue.ts reads them and decides which shape an edit is saved in, so an edit keeps the value's
 * shape and never saves a null or a non-number end. A missing value shows the field's default.
 *
 * Typing is held as a draft and committed when the box loses focus, when the control goes away, or just before the
 * project persists (save, export, deploy; see FieldEditCommits.ts), so Ctrl+S saves what the boxes show. A draft
 * exists only while the text parses (a whole number for an integer range) and makes a complete value: other text is
 * flagged with a message, never reaches the file, and goes back to the saved end when the box loses focus. So a
 * rejected "5.5" leaves nothing of the "5" typed on the way, and a broken value in the file ([4, null]) is only
 * replaced by a valid one. An array or single-number range needs both ends, so an empty box is flagged until both
 * are filled. A stored end is never flagged, even a fraction in an integer range, because some forms mark a range as
 * integers where vanilla content uses fractions (minecraft:explode fuse_length is 0.5 on TNT).
 *
 * The text resets from `data` when the value changes from outside (another object, undo, or a JSON edit), detected
 * by comparing `data` with the last value this control saw or committed.
 */
import { Component, SyntheticEvent, ChangeEvent } from "react";
import "./Range.css";
import IFormComponentProps from "./../dataform/IFormComponentProps.js";
import { FormHelperText, TextField } from "@mui/material";
import { registerFieldEditCommitter } from "./FieldEditCommits";
import {
  RangeShape,
  editRange,
  getRangeWriteShape,
  getShownRangeBounds,
  keepBaselineIfUnchanged,
  parseRangeBound,
} from "../dataform/RangeValue";

export interface IRangeProps extends IFormComponentProps {
  data: unknown;
  objectKey: string | undefined;
  isInt: boolean;
  label?: string;
  onChange?: (
    event: SyntheticEvent<HTMLElement, Event> | React.KeyboardEvent<Element> | null,
    data: IRangeProps
  ) => void;
}

interface IRangeState {
  minText: string;
  maxText: string;
  objectKey: string | undefined;
  dataKey: string;
  /** The value the boxes describe, held until it's committed. */
  draft: { data: unknown } | undefined;
}

let nextRangeId = 0;

function getDataKey(data: unknown): string {
  return JSON.stringify(data ?? null);
}

function toText(value: number | undefined): string {
  return value === undefined ? "" : value.toString();
}

function isInvalid(text: string, isInt: boolean, stored: number | undefined) {
  return text.trim() !== "" && parseRangeBound(text, isInt) === undefined && Number(text) !== stored;
}

function getStateFromData(props: IRangeProps): IRangeState {
  const { min, max } = getShownRangeBounds(props.data, props.field);

  return {
    minText: toText(min),
    maxText: toText(max),
    objectKey: props.objectKey,
    dataKey: getDataKey(props.data),
    draft: undefined,
  };
}

export default class Range extends Component<IRangeProps, IRangeState> {
  private _errorId = "rng-error-" + nextRangeId++;
  private _unregisterCommitter?: () => void;

  constructor(props: IRangeProps) {
    super(props);

    this._handleMinChange = this._handleMinChange.bind(this);
    this._handleMaxChange = this._handleMaxChange.bind(this);
    this._handleMinBlur = this._handleMinBlur.bind(this);
    this._handleMaxBlur = this._handleMaxBlur.bind(this);
    this._commitDraft = this._commitDraft.bind(this);

    this.state = getStateFromData(props);
  }

  static getDerivedStateFromProps(props: IRangeProps, state: IRangeState) {
    if (state.objectKey === props.objectKey && state.dataKey === getDataKey(props.data)) {
      return null;
    }

    return getStateFromData(props);
  }

  componentDidMount() {
    this._unregisterCommitter = registerFieldEditCommitter(this._commitDraft);
  }

  componentWillUnmount() {
    this._unregisterCommitter?.();
    this._commitDraft();
  }

  _handleMinChange(event: ChangeEvent<HTMLInputElement>) {
    this._updateDraft(event.target.value, this.state.maxText, true);
  }

  _handleMaxChange(event: ChangeEvent<HTMLInputElement>) {
    this._updateDraft(this.state.minText, event.target.value, false);
  }

  _handleMinBlur() {
    this._finishEdit(true);
  }

  _handleMaxBlur() {
    this._finishEdit(false);
  }

  _updateDraft(minText: string, maxText: string, isMinEdit: boolean) {
    const min = parseRangeBound(minText, this.props.isInt);
    const max = parseRangeBound(maxText, this.props.isInt);
    let draft: { data: unknown } | undefined;

    // Only text that parses makes a draft; anything else ("5.5" in a whole-number range, "", "-") leaves the saved
    // value as it is. An array or number shape still missing an end makes no draft either (editRange returns
    // undefined), and ends that come back to the saved ones keep the saved value itself.
    if ((isMinEdit ? min : max) !== undefined) {
      const data = keepBaselineIfUnchanged(editRange(this.props.data, { min, max }, this.props.field), this.props.data);

      if (data !== undefined && data !== this.props.data) {
        draft = { data };
      }
    }

    this.setState({ minText, maxText, draft });
  }

  /** Commits the draft without touching the boxes, so text being typed ("1.") isn't rewritten. */
  _commitDraft() {
    const draft = this.state.draft;

    if (!draft) {
      return;
    }

    this.setState({ draft: undefined, dataKey: getDataKey(draft.data) });
    this._updateProp(null, draft.data);
  }

  _finishEdit(isMin: boolean) {
    const draft = this.state.draft;

    this._commitDraft();

    // Show what's saved now: both ends after a commit, or the box's own end when its text wasn't a usable number.
    const shown = getShownRangeBounds(draft ? draft.data : this.props.data, this.props.field);
    const text = isMin ? this.state.minText : this.state.maxText;

    if (draft) {
      this.setState({ minText: toText(shown.min), maxText: toText(shown.max) });
    } else if (parseRangeBound(text, this.props.isInt) === undefined) {
      if (isMin) {
        this.setState({ minText: toText(shown.min) });
      } else {
        this.setState({ maxText: toText(shown.max) });
      }
    }
  }

  _updateProp(event: SyntheticEvent<HTMLElement, Event> | React.KeyboardEvent<Element> | null, data: unknown) {
    if (this.props.onChange) {
      const newProps = {
        data,
        isInt: this.props.isInt,
        form: this.props.form,
        field: this.props.field,
        label: this.props.label,
        objectKey: this.props.objectKey,
      };

      this.props.onChange(event, newProps);
    }
  }

  render() {
    const { minText, maxText } = this.state;
    const name = this.props.label ?? this.props.field?.title ?? this.props.field?.id ?? "Range";
    const { isInt } = this.props;
    const shown = getShownRangeBounds(this.props.data, this.props.field);
    const shape = getRangeWriteShape(this.props.data, this.props.field);
    const needsBothEnds = shape === RangeShape.array || shape === RangeShape.scalar;
    const minMissing = needsBothEnds && minText.trim() === "" && parseRangeBound(maxText, isInt) !== undefined;
    const maxMissing = needsBothEnds && maxText.trim() === "" && parseRangeBound(minText, isInt) !== undefined;
    const minInvalid = isInvalid(minText, isInt, shown.min) || minMissing;
    const maxInvalid = isInvalid(maxText, isInt, shown.max) || maxMissing;
    let errorMessage = isInt ? "Enter a whole number." : "Enter a number.";

    if ((minMissing || maxMissing) && !isInvalid(minText, isInt, shown.min) && !isInvalid(maxText, isInt, shown.max)) {
      errorMessage = "Enter both numbers.";
    }

    let header = <></>;

    if (this.props.label) {
      header = <div className="rng-label">{this.props.label}</div>;
    }

    return (
      <div className="rng-outer">
        {header}
        <div className="rng-data">
          <div className="rng-inner">
            <span className="rng-intro">Random number between </span>
            <div className="rng-cell">
              <TextField
                className="rng-input"
                size="small"
                variant="outlined"
                value={minText}
                error={minInvalid}
                inputProps={{
                  "aria-label": name + " minimum",
                  "aria-describedby": minInvalid ? this._errorId : undefined,
                }}
                onChange={this._handleMinChange}
                onBlur={this._handleMinBlur}
              />
            </div>
            <span className="rng-joiner">and</span>
            <div className="rng-cell">
              <TextField
                className="rng-input"
                size="small"
                variant="outlined"
                value={maxText}
                error={maxInvalid}
                inputProps={{
                  "aria-label": name + " maximum",
                  "aria-describedby": maxInvalid ? this._errorId : undefined,
                }}
                onChange={this._handleMaxChange}
                onBlur={this._handleMaxBlur}
              />
            </div>
          </div>
        </div>
        {(minInvalid || maxInvalid) && (
          <FormHelperText error id={this._errorId}>
            {errorMessage}
          </FormHelperText>
        )}
      </div>
    );
  }
}
