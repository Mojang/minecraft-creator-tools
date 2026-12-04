import { Component, SyntheticEvent } from "react";
import "./ProjectInfoItemDisplay.css";
import IAppProps from "../../appShell/IAppProps";
import { InfoItemCommand } from "./ProjectInfoDisplay";
import ProjectInfoItem from "../../../info/ProjectInfoItem";
import { InfoItemType } from "../../../info/IInfoItemData";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faCircleCheck,
  faCircleXmark,
  faCircleArrowUp,
  faCircleExclamation,
  faTriangleExclamation,
  faCircleInfo,
  faWrench,
  faInfoCircle,
} from "@fortawesome/free-solid-svg-icons";
import {
  Button,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Link,
  Menu,
  MenuItem,
  Tooltip,
  IconButton,
} from "@mui/material";
import ProjectInfoSet from "../../../info/ProjectInfoSet";
import { isEngineVersionHeldForCommands } from "../../../manager/MinEngineVersionManager";
import Utilities from "../../../core/Utilities";
import { getThemeColors } from "../../hooks/theme/useThemeColors";
import IProjectTheme from "../../types/IProjectTheme";
import { withLocalization, WithLocalizationProps } from "../../withLocalization";

export const PT_TILE_LARGE = 0;
export const PT_TILE_SMALL = 1;

interface IProjectInfoItemDisplayProps extends IAppProps, WithLocalizationProps {
  item: ProjectInfoItem;
  itemSet: ProjectInfoSet;
  isBand: boolean;
  isMobile?: boolean;
  theme: IProjectTheme;
  onInfoItemCommand: (command: InfoItemCommand, item: ProjectInfoItem) => Promise<void>;
}

interface IProjectInfoItemDisplayState {
  isInfoDialogOpen: boolean;
  menuAnchorEl: HTMLElement | null;
}

class ProjectInfoItemDisplay extends Component<IProjectInfoItemDisplayProps, IProjectInfoItemDisplayState> {
  constructor(props: IProjectInfoItemDisplayProps) {
    super(props);

    this.state = {
      isInfoDialogOpen: false,
      menuAnchorEl: null,
    };

    this._projectClick = this._projectClick.bind(this);
    this._contextMenuClick = this._contextMenuClick.bind(this);
    this._toggleInfoDialog = this._toggleInfoDialog.bind(this);
    this._handleMenuOpen = this._handleMenuOpen.bind(this);
    this._handleMenuClose = this._handleMenuClose.bind(this);
  }

  _projectClick() {
    if (this.props.onInfoItemCommand !== undefined) {
      this.props.onInfoItemCommand(InfoItemCommand.itemSelect, this.props.item);
    }
  }

  _toggleInfoDialog() {
    this.setState({ isInfoDialogOpen: !this.state.isInfoDialogOpen });
  }

  _handleMenuOpen(e: React.MouseEvent<HTMLElement>) {
    this.setState({ menuAnchorEl: e.currentTarget });
  }

  _handleMenuClose() {
    this.setState({ menuAnchorEl: null });
  }

  async _contextMenuClick(e: SyntheticEvent<HTMLElement, Event>, data?: any | undefined) {
    if (data !== undefined && data.tag !== undefined) {
      await this.props.onInfoItemCommand(InfoItemCommand.runUpdater, data.tag);
    }
  }

  /**
   * Gets the human-readable type label for the item type.
   */
  private getTypeLabel(itemType: InfoItemType): string {
    switch (itemType) {
      case InfoItemType.error:
        return "Error";
      case InfoItemType.warning:
        return "Warning";
      case InfoItemType.recommendation:
        return "Recommendation";
      case InfoItemType.info:
      case InfoItemType.featureAggregate:
        return "Info";
      case InfoItemType.testCompleteSuccess:
        return "Passed";
      case InfoItemType.testCompleteFail:
        return "Failed";
      case InfoItemType.internalProcessingError:
        return "Internal Error";
      default:
        return "";
    }
  }

  /**
   * Gets the appropriate CSS class for the item type badge.
   */
  private getTypeBadgeClass(itemType: InfoItemType): string {
    switch (itemType) {
      case InfoItemType.error:
      case InfoItemType.internalProcessingError:
        return "piid-badge piid-badge-error";
      case InfoItemType.warning:
        return "piid-badge piid-badge-warning";
      case InfoItemType.recommendation:
        return "piid-badge piid-badge-recommendation";
      case InfoItemType.info:
      case InfoItemType.featureAggregate:
        return "piid-badge piid-badge-info";
      case InfoItemType.testCompleteSuccess:
        return "piid-badge piid-badge-success";
      case InfoItemType.testCompleteFail:
        return "piid-badge piid-badge-fail";
      default:
        return "piid-badge";
    }
  }

  render() {
    const colors = getThemeColors();
    const item = this.props.item;
    const topicData = ProjectInfoSet.getTopicData(item.generatorId, item.generatorIndex);

    // Build the message content
    let message = this.props.itemSet.getEffectiveMessage(item);

    if (item.data) {
      if (message && message.length > 0) {
        message += ": ";
      }

      if (typeof item.data === "number") {
        message += Utilities.addCommasToNumber(item.data);
      } else {
        message += item.data.toString();
      }
    }

    // Get location for file link
    let location = "";
    if (item.projectItem && item.projectItem.projectPath) {
      location = item.projectItem.projectPath;

      const hashIndex = location.indexOf("#");
      if (location.startsWith("/zip/") && hashIndex > 0) {
        location = location.substring(hashIndex + 1);
      }
    }

    // Build the rule title - prefer topicData.title, fallback to generatorId
    const ruleTitle = topicData?.title || item.generatorId;
    // Build error code as generatorId + generatorIndex (e.g., "ENTITYTYPE130")
    const errorCode = `${item.generatorId}${item.generatorIndex}`;
    const canNavigate = location.length > 0;

    // Build actions menu if updaters are available. A pack with commands keeps its
    // min_engine_version, so its finding offers no update.
    let actionsElement = <></>;
    if (
      topicData &&
      topicData.updaters &&
      topicData.updaters.length > 0 &&
      !isEngineVersionHeldForCommands(item.dataObject)
    ) {
      const itemMenu = topicData.updaters.map((updater) => ({
        content: updater.action,
        tag: updater,
      }));

      actionsElement = (
        <>
          <IconButton
            size="small"
            className="piid-fixButton"
            aria-label="Fix this issue"
            title="Fix this issue"
            onClick={(event) => {
              event.stopPropagation();
              this._handleMenuOpen(event);
            }}
          >
            <FontAwesomeIcon icon={faWrench} />
          </IconButton>
          <Menu
            anchorEl={this.state.menuAnchorEl}
            open={Boolean(this.state.menuAnchorEl)}
            onClose={this._handleMenuClose}
          >
            {itemMenu.map((menuItem, idx) => (
              <MenuItem
                key={idx}
                onClick={async (e) => {
                  this._handleMenuClose();
                  await this.props.onInfoItemCommand(InfoItemCommand.runUpdater, menuItem.tag as any);
                }}
              >
                {menuItem.content}
              </MenuItem>
            ))}
          </Menu>
        </>
      );
    }

    // Build the type icon
    let typeIcon = <></>;
    const typeLabel = this.getTypeLabel(item.itemType);
    let indicatorCellBg = "";

    if (item.itemType === InfoItemType.internalProcessingError || item.itemType === InfoItemType.error) {
      indicatorCellBg = "piid-indicator-error";
      typeIcon = <FontAwesomeIcon icon={faCircleExclamation} className="piid-typeIcon" aria-hidden="true" />;
    } else if (item.itemType === InfoItemType.recommendation) {
      indicatorCellBg = "piid-indicator-recommendation";
      typeIcon = <FontAwesomeIcon icon={faCircleArrowUp} className="piid-typeIcon" aria-hidden="true" />;
    } else if (item.itemType === InfoItemType.warning) {
      indicatorCellBg = "piid-indicator-warning";
      typeIcon = <FontAwesomeIcon icon={faTriangleExclamation} className="piid-typeIcon" aria-hidden="true" />;
    } else if (item.itemType === InfoItemType.info || item.itemType === InfoItemType.featureAggregate) {
      indicatorCellBg = "piid-indicator-info";
      typeIcon = <FontAwesomeIcon icon={faCircleInfo} className="piid-typeIcon" aria-hidden="true" />;
    } else if (item.itemType === InfoItemType.testCompleteSuccess) {
      indicatorCellBg = "piid-indicator-success";
      typeIcon = <FontAwesomeIcon icon={faCircleCheck} className="piid-typeIcon" aria-hidden="true" />;
    } else if (item.itemType === InfoItemType.testCompleteFail) {
      indicatorCellBg = "piid-indicator-fail";
      typeIcon = <FontAwesomeIcon icon={faCircleXmark} className="piid-typeIcon" aria-hidden="true" />;
    }

    // Build tooltip content with description - error code at top
    const hasDescription = topicData?.description;
    const hasHowToUse = topicData?.howToUse;
    const tooltipContent = (
      <div className="piid-tooltip">
        <div className="piid-tooltip-title">{ruleTitle}</div>
        {hasDescription && <div className="piid-tooltip-description">{topicData.description}</div>}
        {hasHowToUse && (
          <div className="piid-tooltip-howToUse">
            <strong>How to fix:</strong> {topicData.howToUse}
          </div>
        )}
        {topicData?.technicalDescription && (
          <div className="piid-tooltip-technical">
            <em>Technical: {topicData.technicalDescription}</em>
          </div>
        )}
        <div className="piid-tooltip-errorCode">Rule code: {errorCode}</div>
      </div>
    );

    // Build accessible dialog content (same as tooltip but in dialog format)
    const dialogContent = (
      <div className="piid-dialog-content">
        <h3 className="piid-dialog-title">{ruleTitle}</h3>
        {hasDescription && <p className="piid-dialog-description">{topicData.description}</p>}
        {hasHowToUse && (
          <div className="piid-dialog-howToUse">
            <strong>How to fix:</strong> {topicData.howToUse}
          </div>
        )}
        {topicData?.technicalDescription && (
          <p className="piid-dialog-technical">
            <strong>Technical Details:</strong> {topicData.technicalDescription}
          </p>
        )}
        {message && (
          <p className="piid-dialog-message">
            <strong>Message:</strong> {message}
          </p>
        )}
        {location && (
          <p className="piid-dialog-location">
            <strong>File:</strong> <code>{location}</code>
          </p>
        )}
        <div className="piid-dialog-errorCode">Rule code: {errorCode}</div>
      </div>
    );

    // Rule info cell content - always wrap in Tooltip to show error code
    const ruleInfoContent = (
      <div className="piid-ruleContainer">
        <span className="piid-ruleTitle">{ruleTitle}</span>
      </div>
    );

    const ruleInfoCell = (
      <Tooltip title={tooltipContent} placement="bottom-start">
        {ruleInfoContent}
      </Tooltip>
    );

    // Accessible info button for keyboard/screen reader users
    const infoButton = (
      <>
        <IconButton
          size="small"
          className="piid-infoButton"
          aria-label={`View details for ${ruleTitle} (rule ${errorCode})`}
          title="View rule details"
          onClick={(event) => {
            event.stopPropagation();
            this._toggleInfoDialog();
          }}
        >
          <FontAwesomeIcon icon={faInfoCircle} aria-hidden="true" />
        </IconButton>
        <Dialog open={this.state.isInfoDialogOpen} onClose={this._toggleInfoDialog}>
          <DialogTitle>{`Rule Details: ${ruleTitle}`}</DialogTitle>
          <DialogContent>{dialogContent}</DialogContent>
          <DialogActions>
            <Button onClick={this._toggleInfoDialog}>Close</Button>
          </DialogActions>
        </Dialog>
      </>
    );

    // Keyboard-accessible navigation control. The whole row keeps an onClick for
    // mouse convenience, but the row element itself must stay a plain table row
    // (its implicit "row" role) — putting role="button" on a <tr> breaks table
    // semantics and nests the row's own info/fix buttons inside an interactive
    // element (WCAG 4.1.2 Name/Role/Value, axe nested-interactive). So the file
    // path is rendered as a real <button> styled as a link, giving keyboard and
    // screen-reader users a focusable target inside the cell. stopPropagation
    // prevents the bubbled click from also firing the row's mouse onClick.
    const locationElement = location ? (
      <Link
        component="button"
        type="button"
        underline="none"
        className="piid-locationLink"
        aria-label={this.props.intl.formatMessage({ id: "project_editor.info.go_to_aria" }, { location })}
        onClick={(event) => {
          event.stopPropagation();
          this._projectClick();
        }}
        sx={{
          color: "inherit",
          padding: 0,
          border: 0,
          background: "none",
          cursor: "pointer",
          textAlign: "left",
          textDecoration: "none",
          verticalAlign: "baseline",
        }}
      >
        {location}
      </Link>
    ) : null;

    if (this.props.isMobile) {
      return (
        <div
          className={`piid-card ${indicatorCellBg}${canNavigate ? " piid-rowClickable" : ""}`}
          style={{
            backgroundColor: this.props.isBand ? colors.background2 : "transparent",
          }}
          onClick={canNavigate ? this._projectClick : undefined}
        >
          <div className="piid-cardHeader">
            <div className="piid-typeContainer">
              {typeIcon}
              <span className={this.getTypeBadgeClass(item.itemType)}>{typeLabel}</span>
            </div>
            <span className="piid-code" title={`Rule code ${errorCode}`}>
              {errorCode}
            </span>
            <div className="piid-actionsContainer">
              {infoButton}
              {actionsElement}
            </div>
          </div>
          <div className="piid-cardBody">
            <div className="piid-cardRule" style={{ color: colors.foreground2 }}>
              {ruleInfoCell}
            </div>
            {message && (
              <div className="piid-cardMessage" style={{ color: colors.foreground2 }}>
                {message}
              </div>
            )}
            {location && (
              <div className="piid-cardLocation" style={{ color: colors.foreground2 }} title={location}>
                {locationElement}
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <tr
        className={`piid-row${canNavigate ? " piid-rowClickable" : ""}`}
        style={{
          backgroundColor: this.props.isBand ? colors.background2 : "transparent",
        }}
        onClick={canNavigate ? this._projectClick : undefined}
      >
        {/* Type indicator column */}
        <td className={"piid-cell piid-typeCell " + indicatorCellBg} aria-label={typeLabel}>
          <div className="piid-typeContainer">
            {typeIcon}
            <span className={this.getTypeBadgeClass(item.itemType)}>{typeLabel}</span>
          </div>
        </td>

        {/* Error code column */}
        <td
          className="piid-cell piid-codeCell"
          style={{
            color: colors.foreground2,
          }}
          title={`Rule code ${errorCode}`}
        >
          <span className="piid-code">{errorCode}</span>
        </td>

        {/* Rule info column - title and area */}
        <td
          className="piid-cell piid-ruleCell"
          style={{
            color: colors.foreground2,
          }}
        >
          {ruleInfoCell}
        </td>

        {/* Message column */}
        <td
          className="piid-cell piid-messageCell"
          style={{
            color: colors.foreground2,
          }}
        >
          {message}
        </td>

        {/* File location column */}
        <td
          className="piid-cell piid-locationCell"
          style={{
            color: colors.foreground2,
          }}
          title={location}
        >
          {locationElement}
        </td>

        {/* Actions column - info button + fix button */}
        <td
          className="piid-cell piid-actionsCell"
          style={{
            color: colors.foreground2,
          }}
        >
          <div className="piid-actionsContainer">
            {infoButton}
            {actionsElement}
          </div>
        </td>
      </tr>
    );
  }
}

export default withLocalization(ProjectInfoItemDisplay);
